// SPDX-License-Identifier: AGPL-3.0-only
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { vietnamToday, type DebtOffsetCandidates, type JournalVoucherRequest } from "@ludy/kernel-contract";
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

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal2' as const, mfaAt: Math.floor(Date.now() / 1000) });

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();
    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: "test-app-pw", ludy_worker: "test-worker-pw" });
    const app = new URL(adminUrl);
    app.username = "ludy_app";
    app.password = "test-app-pw";
    pool = createPool({ connectionString: app.toString(), max: 4 });
    db = createDb(pool);
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('covers balanced Dr 331 / Cr 131 offset, cap enforcement, and cross-org/entity RLS isolation', async () => {
    const u1 = await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `u1-${randomUUID().slice(0, 8)}@example.com`, name: null });
    const { orgId: org1 } = await createOrg(rt, asUser(u1), 'Org 1');
    
    const { id: le1 } = await rt.execute<{ id: string }>('kernel.legal_entity.create', { name: 'LE1', kind: 'company', taxCode: null, parentId: null }, { actor: asUser(u1), orgId: org1 });
    const { partyId: p1 } = await rt.execute<{ partyId: string }>('kernel.party.create', { name: 'Party 1', kind: 'person' }, { actor: asUser(u1), orgId: org1 });

    const { proposalId } = await rt.execute<{ proposalId: string }>('kernel.proposal.request', {
      command: 'finance.journal_voucher.record',
      input: {
        date: TODAY,
        description: 'Setup',
        legalEntityId: le1,
        lines: [
          { account: '1311', partyId: p1, debit: '1000000', credit: '0' },
          { account: '3311', partyId: p1, debit: '0', credit: '400000' },
          { account: '1111', partyId: null, debit: '0', credit: '1000000' },
          { account: '1111', partyId: null, debit: '400000', credit: '0' }
        ]
      }
    }, { actor: asUser(u1), orgId: org1, idempotencyKey: randomUUID() });

    await rt.execute('kernel.proposal.approve', { id: proposalId, revision: 1 }, { actor: asUser(u1), orgId: org1 });

    const cands = await rt.query<DebtOffsetCandidates>('finance.debt_offset.candidates', { legalEntityId: le1 }, { actor: asUser(u1), orgId: org1 });
    expect(cands.candidates).toHaveLength(1);
    expect(cands.candidates[0]!.open131).toBe('1000000');
    expect(cands.candidates[0]!.open331).toBe('400000');
    expect(cands.candidates[0]!.offsetable).toBe('400000');

    await expect(rt.query<JournalVoucherRequest>('finance.debt_offset.propose', { partyId: p1, legalEntityId: le1, amount: 500000 }, { actor: asUser(u1), orgId: org1 }))
      .rejects.toThrow(/Số tiền bù trừ không được vượt quá số dư tối đa có thể bù trừ/);

    const prop = await rt.query<JournalVoucherRequest>('finance.debt_offset.propose', { partyId: p1, legalEntityId: le1, amount: 400000 }, { actor: asUser(u1), orgId: org1 });
    expect(prop.lines).toHaveLength(2);
    expect(prop.lines[0]!.account).toBe('331');
    expect(prop.lines[0]!.debit).toBe('400000');
    expect(prop.lines[1]!.account).toBe('131');
    expect(prop.lines[1]!.credit).toBe('400000');

    // Cross-org
    const u2 = await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `u2-${randomUUID().slice(0, 8)}@example.com`, name: null });
    const { orgId: org2 } = await createOrg(rt, asUser(u2), 'Org 2');
    await expect(rt.query<DebtOffsetCandidates>('finance.debt_offset.candidates', { legalEntityId: le1 }, { actor: asUser(u2), orgId: org2 }))
      .rejects.toThrow();
  });
});
