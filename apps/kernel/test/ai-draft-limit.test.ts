import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type pg from 'pg';
import type { BlobStore, Runtime } from '@ludy/kernel-runtime';
import { afterAll, describe, expect, it } from 'vitest';
import { DRAFT_BUDGET_REPLICAS_MAX, DraftBudget } from '../src/ai-draft-limit.ts';
import type { AuthUser } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import type { SocialDrafter } from '../src/rpc.ts';

const CONFIG_BASE = {
  DATABASE_URL: 'postgres://localhost/x',
  AUTH_JWT_SECRET: 'x'.repeat(32),
  AUTH_ISSUER: 'ludy-auth',
  AUTH_UPSTREAM_URL: 'http://127.0.0.1:9',
  WEB_DIST: '/nonexistent',
};

describe('DraftBudget', () => {
  it('lets a member draft one at a time and a few a minute, and an org a few more across its members', () => {
    let now = 0;
    const budget = new DraftBudget({ perUserPerMinute: 2, perOrgPerMinute: 3, now: () => now });
    const first = budget.take('org-a', 'u1');
    expect(first.allowed).toBe(true);
    // A second draft while the first runs waits for it.
    expect(budget.take('org-a', 'u1')).toMatchObject({ allowed: false, reason: 'busy' });
    if (first.allowed) first.release();
    const second = budget.take('org-a', 'u1');
    expect(second.allowed).toBe(true);
    if (second.allowed) second.release();
    // Two a minute for this member.
    expect(budget.take('org-a', 'u1')).toMatchObject({ allowed: false, reason: 'user' });
    // Another member of the org gets the org's third, then the org is out.
    const other = budget.take('org-a', 'u2');
    expect(other.allowed).toBe(true);
    if (other.allowed) other.release();
    expect(budget.take('org-a', 'u3')).toMatchObject({ allowed: false, reason: 'org' });
    // Another org is not affected.
    expect(budget.take('org-b', 'u1').allowed).toBe(true);
    // A minute later the budgets are back.
    now += 60_000;
    expect(budget.take('org-a', 'u1').allowed).toBe(true);
  });

  it('charges a member nothing for a draft the org budget refuses', () => {
    let now = 0;
    // One draft a minute per member, two per org (one back every 30 seconds).
    const budget = new DraftBudget({ perUserPerMinute: 1, perOrgPerMinute: 2, now: () => now });
    for (const user of ['u1', 'u2']) {
      const t = budget.take('org-a', user);
      if (t.allowed) t.release();
    }
    expect(budget.take('org-a', 'u3')).toMatchObject({ allowed: false, reason: 'org' });
    // 30 seconds later the org has one draft back; u3 was not charged, so it gets it (charged, it would wait a minute).
    now += 30_000;
    expect(budget.take('org-a', 'u3').allowed).toBe(true);
  });

  it('releases a ticket once, whatever calls it again', () => {
    const budget = new DraftBudget();
    const t = budget.take('org', 'u');
    expect(t.allowed).toBe(true);
    if (t.allowed) {
      t.release();
      t.release();
    }
    expect(budget.take('org', 'u').allowed).toBe(true);
  });

  it('refunds a ticket once when no model call was needed, restoring both user and org rate tokens', () => {
    const now = 0;
    const budget = new DraftBudget({ perUserPerMinute: 1, perOrgPerMinute: 1, now: () => now });
    const quietTicket = budget.take('org', 'u1');
    expect(quietTicket.allowed).toBe(true);
    // While still running, another call for the same user is busy even after refund.
    if (quietTicket.allowed) {
      quietTicket.refund?.();
      quietTicket.refund?.();
      expect(budget.take('org', 'u1')).toMatchObject({ allowed: false, reason: 'busy' });
      quietTicket.release();
    }
    // Once released, both user and org still have their 1/minute token available.
    const realTicket = budget.take('org', 'u1');
    expect(realTicket.allowed).toBe(true);
    if (realTicket.allowed) realTicket.release();
    expect(budget.take('org', 'u1')).toMatchObject({ allowed: false, reason: 'user' });
    expect(budget.take('org', 'u2')).toMatchObject({ allowed: false, reason: 'org' });
  });

  it('scales per-minute user and org caps by replica count (1, 2, 3, 10) and clamps at a floor of 1', () => {
    const one = new DraftBudget();
    expect(one.replicas).toBe(1);
    expect(one.perUserPerMinute).toBe(6);
    expect(one.perOrgPerMinute).toBe(30);

    const explicitUndefined = new DraftBudget({ replicas: undefined });
    expect(explicitUndefined.replicas).toBe(1);
    expect(explicitUndefined.perUserPerMinute).toBe(6);
    expect(explicitUndefined.perOrgPerMinute).toBe(30);

    const two = new DraftBudget({ replicas: 2 });
    expect(two.perUserPerMinute).toBe(3);
    expect(two.perOrgPerMinute).toBe(15);

    const three = new DraftBudget({ replicas: 3 });
    expect(three.perUserPerMinute).toBe(2);
    expect(three.perOrgPerMinute).toBe(10);

    const ten = new DraftBudget({ replicas: 10 });
    expect(ten.perUserPerMinute).toBe(1);
    expect(ten.perOrgPerMinute).toBe(3);

    const clamped = new DraftBudget({ perUserPerMinute: 4, perOrgPerMinute: 20, replicas: 10 });
    expect(clamped.perUserPerMinute).toBe(1);
    expect(clamped.perOrgPerMinute).toBe(2);

    const floorOne = new DraftBudget({ perUserPerMinute: 1, perOrgPerMinute: 1, replicas: 5 });
    expect(floorOne.perUserPerMinute).toBe(1);
    expect(floorOne.perOrgPerMinute).toBe(1);
  });

  it('enforces scaled per-user and per-org limits and preserves refund/release behavior', () => {
    const now = 0;
    const budget = new DraftBudget({ replicas: 2, now: () => now });
    // Default 6 / 2 = 3 per user per minute, 30 / 2 = 15 per org per minute.
    for (let i = 0; i < 3; i += 1) {
      const ticket = budget.take('org-a', 'u1');
      expect(ticket.allowed).toBe(true);
      if (ticket.allowed) {
        if (i === 0) {
          // Refunding restores both user and org tokens; busy still blocks until release.
          ticket.refund?.();
          expect(budget.take('org-a', 'u1')).toMatchObject({ allowed: false, reason: 'busy' });
        }
        ticket.release();
      }
    }
    // u1 spent 2 real tokens + 1 refunded = 2 used; 1 left.
    const thirdReal = budget.take('org-a', 'u1');
    expect(thirdReal.allowed).toBe(true);
    if (thirdReal.allowed) thirdReal.release();
    expect(budget.take('org-a', 'u1')).toMatchObject({ allowed: false, reason: 'user' });

    // 12 more across u2..u5 exhausts the 15/min org bucket (3 + 12 = 15).
    for (let u = 2; u <= 5; u += 1) {
      for (let k = 0; k < 3; k += 1) {
        const ticket = budget.take('org-a', `u${u}`);
        expect(ticket.allowed).toBe(true);
        if (ticket.allowed) ticket.release();
      }
    }
    expect(budget.take('org-a', 'u6')).toMatchObject({ allowed: false, reason: 'org' });
  });

  it('fails closed on invalid replicas or non-positive base limits', () => {
    for (const bad of [0, -1, 1.5, DRAFT_BUDGET_REPLICAS_MAX + 1, Number.NaN, Number.POSITIVE_INFINITY, '2', null]) {
      expect(() => new DraftBudget({ replicas: bad as unknown as number })).toThrow(/replicas/);
    }
    for (const bad of [0, -2, 1.5, Number.NaN]) {
      expect(() => new DraftBudget({ perUserPerMinute: bad, replicas: 2 })).toThrow(/perUserPerMinute/);
      expect(() => new DraftBudget({ perOrgPerMinute: bad, replicas: 2 })).toThrow(/perOrgPerMinute/);
    }
  });
});

describe('LUDY_API_REPLICAS config and wiring (#6044)', () => {
  const webDist = mkdtempSync(join(tmpdir(), 'ludy-draft-budget-'));
  writeFileSync(join(webDist, 'index.html'), '<!doctype html><title>Ludy</title>');

  afterAll(() => {
    rmSync(webDist, { recursive: true, force: true });
  });

  it('defaults LUDY_API_REPLICAS to 1, accepts 1..100, and fails closed on invalid values', () => {
    expect(loadConfig(CONFIG_BASE).LUDY_API_REPLICAS).toBe(1);
    expect(loadConfig({ ...CONFIG_BASE, LUDY_API_REPLICAS: '' }).LUDY_API_REPLICAS).toBe(1);
    expect(loadConfig({ ...CONFIG_BASE, LUDY_API_REPLICAS: '   ' }).LUDY_API_REPLICAS).toBe(1);
    expect(loadConfig({ ...CONFIG_BASE, LUDY_API_REPLICAS: '1' }).LUDY_API_REPLICAS).toBe(1);
    expect(loadConfig({ ...CONFIG_BASE, LUDY_API_REPLICAS: ' 3 ' }).LUDY_API_REPLICAS).toBe(3);
    expect(loadConfig({ ...CONFIG_BASE, LUDY_API_REPLICAS: '100' }).LUDY_API_REPLICAS).toBe(100);

    for (const bad of ['0', '-1', '101', '1.5', '2.0', 'abc', '1e2']) {
      expect(() => loadConfig({ ...CONFIG_BASE, LUDY_API_REPLICAS: bad })).toThrow(/LUDY_API_REPLICAS/);
    }
  });

  it('wires LUDY_API_REPLICAS into HTTP RPC DraftBudgets', async () => {
    const orgId = '01900000-0000-7000-8000-000000000010';
    const userId = '01900000-0000-7000-8000-000000000020';
    const config = loadConfig({ ...CONFIG_BASE, WEB_DIST: webDist, LUDY_API_REPLICAS: '3' });
    const fakeDb = {
      getExecutor: () => ({
        transformQuery: (node: unknown) => node,
        compileQuery: () => ({ query: {}, sql: '', parameters: [] }),
        executeQuery: async () => ({ rows: [{ org_id: orgId, slug: 'acme', name: 'Acme', role: 'member' }] }),
      }),
    };
    const runtime = {
      installed: () => true,
      modules: () => ['kernel'],
      forUser: async <T>(_actor: unknown, fn: (db: never) => Promise<T>) => fn(fakeDb as never),
      query: async () => ({
        items: [{ kind: 'flag', app: 'finance', id: 'f1', title: 'Flag', href: '/ke-toan', severity: 'warn', count: 1 }],
      }),
    } as unknown as Runtime;
    let briefCalls = 0;
    const socialWriter: SocialDrafter = {
      draft: async () => null,
      rewrite: async () => null,
      brief: async () => {
        briefCalls += 1;
        return { writtenBy: 'vy', sentences: ['Tom tat'], final: true };
      },
    };
    const user: AuthUser = {
      userId,
      email: 'member@example.com',
      name: 'Member',
      aal: 'aal1',
      sessionId: 'sess-1',
      mfaAt: null,
    };
    const app = createHttpApp({
      config,
      runtime,
      store: {} as BlobStore,
      authenticate: async () => user,
      pool: {} as pg.Pool,
      aiEnabled: true,
      socialWriter,
    });
    const callBrief = () =>
      app.request('/api/rpc/today/brief', {
        method: 'POST',
        headers: {
          authorization: 'Bearer test-token',
          'x-ludy-org': 'acme',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ json: { language: 'vi' } }),
      });

    // Default 6/min scaled by LUDY_API_REPLICAS=3 allows 2 model calls per minute, then falls back to template.
    for (const expectVy of [true, true, false]) {
      const res = await callBrief();
      expect(res.status).toBe(200);
      const body = (await res.json()) as { json: { writtenBy: string; final: boolean } };
      expect(body.json.writtenBy).toBe(expectVy ? 'vy' : 'template');
      expect(body.json.final).toBe(expectVy);
    }
    expect(briefCalls).toBe(2);
  });
});
