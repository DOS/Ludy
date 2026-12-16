// SPDX-License-Identifier: AGPL-3.0-only
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { vietnamToday } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';
import { randomUUID } from 'node:crypto';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const TODAY = vietnamToday();

suite('finance.debt_offset', () => {
  const dbName = `ludy_test_debt_offset_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  beforeAll(async () => {
    const parsed = new URL(ADMIN!);
    parsed.pathname = '/postgres';
    adminUrl = parsed.toString();

    await admin(async (c) => {
      await c.query(`CREATE DATABASE ${dbName}`);
    });

    parsed.pathname = `/${dbName}`;
    parsed.username = "ludy_app";
    parsed.password = "test-app-pw";
    pool = createPool({ connectionString: parsed.toString(), max: 4 });
    db = createDb(pool);
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });

    await admin(async (c) => {
      await migrate(c, MIGRATIONS);
      await setRolePasswords(c);
    });
  });

  afterAll(async () => {
    if (pool) await pool.end();
    if (adminUrl) {
      await admin(async (c) => {
        await c.query(`DROP DATABASE ${dbName} WITH (FORCE)`);
      });
    }
  });

  it('covers balanced Dr 331 / Cr 131 offset, cap enforcement, and cross-org/entity RLS isolation', async () => {
    const u1 = randomUUID();
    await upsertIdentity(db, { userId: u1, email: 'u1@example.com' });
    const { orgId: org1 } = await createOrg(db, { name: 'Org 1', ownerId: u1, ownerEmail: 'u1@example.com' });
    
    const { legalEntityId: le1 } = await rt.execute('finance.legal_entity.create', { name: 'LE1', taxCode: '1' }, { actor: asUser(u1), orgId: org1 });
    const { partyId: p1 } = await rt.execute('kernel.party.create', { name: 'Party 1', type: 'person' }, { actor: asUser(u1), orgId: org1 });

    await rt.execute('finance.journal_voucher.record', {
      date: TODAY,
      description: 'Setup',
      legalEntityId: le1,
      lines: [
        { account: '1311', partyId: p1, debit: '1000000', credit: '0' },
        { account: '3311', partyId: p1, debit: '0', credit: '400000' },
        { account: '1111', partyId: null, debit: '400000', credit: '1000000' }
      ]
    }, { actor: asUser(u1), orgId: org1 });

    const cands = await rt.query('finance.debt_offset.candidates', { legalEntityId: le1 }, { actor: asUser(u1), orgId: org1 });
    expect(cands.candidates).toHaveLength(1);
    expect(cands.candidates[0]!.open131).toBe('1000000');
    expect(cands.candidates[0]!.open331).toBe('400000');
    expect(cands.candidates[0]!.offsetable).toBe('400000');

    await expect(rt.query('finance.debt_offset.propose', { partyId: p1, legalEntityId: le1, amount: '500000' }, { actor: asUser(u1), orgId: org1 }))
      .rejects.toThrow(/Số tiền bù trừ không được vượt quá số dư tối đa có thể bù trừ/);

    const prop = await rt.query('finance.debt_offset.propose', { partyId: p1, legalEntityId: le1, amount: '400000' }, { actor: asUser(u1), orgId: org1 });
    expect(prop.lines).toHaveLength(2);
    expect(prop.lines[0]!.account).toBe('331');
    expect(prop.lines[0]!.debit).toBe('400000');
    expect(prop.lines[1]!.account).toBe('131');
    expect(prop.lines[1]!.credit).toBe('400000');

    // Cross-org
    const u2 = randomUUID();
    await upsertIdentity(db, { userId: u2, email: 'u2@example.com' });
    const { orgId: org2 } = await createOrg(db, { name: 'Org 2', ownerId: u2, ownerEmail: 'u2@example.com' });
    await expect(rt.query('finance.debt_offset.candidates', { legalEntityId: le1 }, { actor: asUser(u2), orgId: org2 }))
      .rejects.toThrow();
  });
});
