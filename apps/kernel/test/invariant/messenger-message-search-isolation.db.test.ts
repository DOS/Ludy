// SPDX-License-Identifier: AGPL-3.0-only
// Security invariant suite for messenger.message.search (#13395):
// Verifies private-channel non-member exclusion, DM non-participant exclusion,
// fail-closed 404 on inaccessible explicit channelId, and cross-org tenant isolation.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  MessengerChannelView,
  MessengerMessageSearchResult,
  MessengerMessageSendResult,
} from '@ludy/kernel-contract';
import { DomainError, Runtime, type UserActor } from '@ludy/kernel-runtime';
import { messengerCommands, messengerQueries } from '@ludy/mod-messenger';
import {
  createDbClient,
  createDbPool,
  resolveDbIdentifiers,
  setActiveRolePasswords,
  type DbIdentifiers,
} from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Messenger message search authorization and tenant isolation invariants (#13395)', () => {
  const dbName = `ludy_test_msg_search_inv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let pool: pg.Pool;
  let runtime: Runtime;

  let orgA = '';
  let orgB = '';
  let ownerA = '';
  let memberA = '';
  let outsiderA = '';
  let ownerB = '';

  const asUser = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal1',
    sessionId: randomUUID(),
  });

  async function withAdmin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);

    const appUrl = new URL(adminUrl);
    appUrl.username = dbIds ? dbIds.roleName('ludy_app') : 'ludy_app';
    appUrl.password = 'test-app-pw';
    pool = createDbPool({ connectionString: appUrl.toString(), max: 4 }, dbIds);
    const db = createDb(pool);

    runtime = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...messengerCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...messengerQueries],
    });

    ownerA = await upsertIdentity(db, {
      issuer: 'msg-search-inv-13395',
      subject: randomUUID(),
      email: 'ownera-search-inv@example.test',
      name: 'Owner A',
    });
    memberA = await upsertIdentity(db, {
      issuer: 'msg-search-inv-13395',
      subject: randomUUID(),
      email: 'membera-search-inv@example.test',
      name: 'Member A',
    });
    outsiderA = await upsertIdentity(db, {
      issuer: 'msg-search-inv-13395',
      subject: randomUUID(),
      email: 'outsidera-search-inv@example.test',
      name: 'Outsider A',
    });
    ownerB = await upsertIdentity(db, {
      issuer: 'msg-search-inv-13395',
      subject: randomUUID(),
      email: 'ownerb-search-inv@example.test',
      name: 'Owner B',
    });

    orgA = (await createOrg(runtime, asUser(ownerA), 'Search Isolation Org A')).orgId;
    orgB = (await createOrg(runtime, asUser(ownerB), 'Search Isolation Org B')).orgId;

    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'member'), ($1, $3, 'member')`,
        [orgA, memberA, outsiderA],
      );
    });
  }, 120_000);

  afterAll(async () => {
    await pool?.end().catch(() => undefined);
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  }, 30_000);

  it('blocks private-channel non-members, DM non-participants, and cross-org callers from reading hits', async () => {
    const publicCh = await runtime.execute<MessengerChannelView>(
      'messenger.channel.create',
      { kind: 'public', name: 'General Finance' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const privateCh = await runtime.execute<MessengerChannelView>(
      'messenger.channel.create',
      { kind: 'private', name: 'Secret Treasury', memberIds: [memberA] },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const dmCh = await runtime.execute<MessengerChannelView>(
      'messenger.dm.open',
      { peerUserId: memberA },
      { actor: asUser(ownerA), orgId: orgA },
    );

    const pubMsg = await runtime.execute<MessengerMessageSendResult>(
      'messenger.message.send',
      { channelId: publicCh.id, body: 'Báo cáo ngân sách công khai tháng 12' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await runtime.execute<MessengerMessageSendResult>(
      'messenger.message.send',
      { channelId: privateCh.id, body: 'Báo cáo ngân sách bí mật riêng tư' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await runtime.execute<MessengerMessageSendResult>(
      'messenger.message.send',
      { channelId: dmCh.id, body: 'Báo cáo ngân sách trao đổi trực tiếp' },
      { actor: asUser(ownerA), orgId: orgA },
    );

    // memberA (participant in all three) sees public, private, and DM hits.
    const resMember = await runtime.query<MessengerMessageSearchResult>(
      'messenger.message.search',
      { q: 'ngan sach', limit: 20 },
      { actor: asUser(memberA), orgId: orgA },
    );
    const memberChannels = new Set(resMember.hits.map((h) => h.channelId));
    expect(memberChannels.has(publicCh.id)).toBe(true);
    expect(memberChannels.has(privateCh.id)).toBe(true);
    expect(memberChannels.has(dmCh.id)).toBe(true);

    // outsiderA (in orgA, not in privateCh or dmCh) ONLY sees the public channel hit.
    const resOutsider = await runtime.query<MessengerMessageSearchResult>(
      'messenger.message.search',
      { q: 'ngan sach', limit: 20 },
      { actor: asUser(outsiderA), orgId: orgA },
    );
    expect(resOutsider.hits.map((h) => h.messageId)).toEqual([pubMsg.message.id]);

    // Explicit channelId pointing to an inaccessible private channel fails closed with 404.
    await expect(
      runtime.query(
        'messenger.message.search',
        { q: 'ngan sach', channelId: privateCh.id },
        { actor: asUser(outsiderA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 } satisfies Partial<DomainError>);

    // Explicit channelId pointing to an inaccessible DM fails closed with 404.
    await expect(
      runtime.query(
        'messenger.message.search',
        { q: 'ngan sach', channelId: dmCh.id },
        { actor: asUser(outsiderA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 } satisfies Partial<DomainError>);

    // Cross-org isolation: ownerB in orgB gets zero hits and 404 on explicit channelId from orgA.
    const resOtherOrg = await runtime.query<MessengerMessageSearchResult>(
      'messenger.message.search',
      { q: 'ngan sach', limit: 20 },
      { actor: asUser(ownerB), orgId: orgB },
    );
    expect(resOtherOrg.hits).toEqual([]);

    await expect(
      runtime.query(
        'messenger.message.search',
        { q: 'ngan sach', channelId: publicCh.id },
        { actor: asUser(ownerB), orgId: orgB },
      ),
    ).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 } satisfies Partial<DomainError>);
  });
});
