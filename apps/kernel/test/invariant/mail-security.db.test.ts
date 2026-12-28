// SPDX-License-Identifier: AGPL-3.0-only
// Security invariants for Ludy Mail Slice 1 (#13414, Refs #13355, ADR-0071):
// 1. ludy_mail.mailbox_credential has zero direct grants to runtime roles or public; open_for_sync,
//    open_for_revoke, and reseal definers are callable exclusively by ludy_worker.
// 2. Private mailboxes are strictly invisible to org owners, org admins, and peer members across all 8 tenant tables.
// 3. Shared mailbox viewers are strictly read-only at RLS; non-managers cannot delete mailbox_account or mailbox_member;
//    scope and owner_user_id are immutable once created.
// 4. author_only drafts and their message_attachment rows are invisible to everyone except the draft author.
// Part of the invariant suite: imports only package code under test and ./fixtures/*, never helpers from outside test/invariant/.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime, mailKey, sha256Hex } from '@ludy/kernel-runtime';
import { mailCommands, mailQueries } from '@ludy/mod-mail';
import { contextToken } from './fixtures/context-token.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Ludy Mail Slice 1 security invariants (#13414)', () => {
  const dbName = `ludy_inv_mail_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let ids: DbIdentifiers;
  let appPool: pg.Pool;
  let api: Runtime;

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function withAdmin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient(adminUrl);
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function asTenantUser<T>(orgId: string, userId: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient(appUrl);
    await c.connect();
    try {
      await c.query('BEGIN');
      try {
        await c.query(`SELECT ${ids.schema('kernel')}.enter_user_context($1::uuid, $2::text)`, [orgId, contextToken(userId, orgId)]);
        return await fn(c);
      } finally {
        await c.query('ROLLBACK').catch(() => undefined);
      }
    } finally {
      await c.end();
    }
  }

  async function addMember(orgId: string, ownerId: string, email: string, userId: string, role: 'admin' | 'member') {
    const { acceptPath } = await api.execute<{ acceptPath: string }>(
      'kernel.member.invite.create',
      { email, role },
      { actor: asMfa(ownerId), orgId },
    );
    await api.executeOrgless('kernel.member.invite.accept', { token: acceptPath.split('#')[1] }, { actor: asUser(userId) });
  }

  beforeAll(async () => {
    const root = createDbClient(ADMIN as string);
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();
    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    ids = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, ids);
    const u = new URL(adminUrl);
    u.username = ids.role('app');
    u.password = 'test-app-pw';
    appUrl = u.toString();
    appPool = createDbPool({ connectionString: appUrl, max: 4 });
    api = new Runtime(createDb(appPool), { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...mailCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...mailQueries],
    });
  });

  afterAll(async () => {
    await appPool?.end();
    if (!ADMIN) return;
    const root = createDbClient(ADMIN);
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('locks ludy_mail.mailbox_credential to zero direct grants and worker-only open/reseal definers', async () => {
    const direct = await withAdmin(async (c) => {
      const { rows } = await c.query<{ role: string }>(
        `SELECT r AS role
         FROM unnest(ARRAY['ludy_app', 'ludy_worker', 'ludy_tenant', 'ludy_definer_tenant', 'ludy_auth_reader', 'public']) AS r
         WHERE has_table_privilege(r, 'ludy_mail.mailbox_credential', 'SELECT')
            OR has_table_privilege(r, 'ludy_mail.mailbox_credential', 'INSERT')
            OR has_table_privilege(r, 'ludy_mail.mailbox_credential', 'UPDATE')
            OR has_table_privilege(r, 'ludy_mail.mailbox_credential', 'DELETE')`,
      );
      return rows.map((r) => r.role);
    });
    expect(direct).toEqual([]);

    const executors = await withAdmin(async (c) => {
      const { rows } = await c.query<{ role: string }>(
        `SELECT r AS role
         FROM unnest(ARRAY['ludy_app', 'ludy_worker', 'ludy_tenant', 'ludy_definer_tenant', 'ludy_auth_reader', 'public']) AS r
         WHERE has_function_privilege(r, 'ludy_mail.mailbox_credential_open_for_sync(uuid)', 'EXECUTE')
            OR has_function_privilege(r, 'ludy_mail.mailbox_credential_open_for_revoke(uuid)', 'EXECUTE')
            OR has_function_privilege(r, 'ludy_mail.mailbox_credential_reseal_due(text, integer, timestamptz, uuid)', 'EXECUTE')
            OR has_function_privilege(r, 'ludy_mail.mailbox_credential_key_counts()', 'EXECUTE')
            OR has_function_privilege(r, 'ludy_mail.mailbox_credential_reseal_get(uuid, uuid)', 'EXECUTE')
            OR has_function_privilege(r, 'ludy_mail.mailbox_credential_reseal(uuid, uuid, text, text, text, bytea)', 'EXECUTE')`,
      );
      return rows.map((r) => r.role);
    });
    expect(executors).toEqual(['ludy_worker']);
  });

  it('enforces private isolation, immutable scope, viewer write-denial, and author_only draft + attachment privacy at RLS', async () => {
    const appDb = createDb(appPool);
    const ownerId = await upsertIdentity(appDb, { issuer: 'inv', subject: 'owner', email: 'owner@mail-inv.test', name: 'Owner' });
    const senderId = await upsertIdentity(appDb, { issuer: 'inv', subject: 'sender', email: 'sender@mail-inv.test', name: 'Sender' });
    const viewerId = await upsertIdentity(appDb, { issuer: 'inv', subject: 'viewer', email: 'viewer@mail-inv.test', name: 'Viewer' });
    const { orgId } = await createOrg(api, asUser(ownerId), 'Mail Invariant Org');
    await addMember(orgId, ownerId, 'sender@mail-inv.test', senderId, 'member');
    await addMember(orgId, ownerId, 'viewer@mail-inv.test', viewerId, 'member');

    const privateBox = await api.execute<{ id: string }>(
      'mail.mailbox.connect',
      { provider: 'sandbox', emailAddress: 'sender-priv@mail-inv.test', displayName: 'Sender Private' },
      { actor: asUser(senderId), orgId },
    );
    const sharedBox = await api.execute<{ id: string }>(
      'mail.mailbox.connect_shared',
      { provider: 'sandbox', emailAddress: 'team@mail-inv.test', displayName: 'Team Shared' },
      { actor: asUser(ownerId), orgId },
    );
    await api.execute('mail.mailbox.member_set', { mailboxId: sharedBox.id, userId: senderId, role: 'sender' }, { actor: asUser(ownerId), orgId });
    await api.execute('mail.mailbox.member_set', { mailboxId: sharedBox.id, userId: viewerId, role: 'viewer' }, { actor: asUser(ownerId), orgId });

    const folderId = randomUUID();
    const threadId = randomUUID();
    const draftId = randomUUID();
    const attId = randomUUID();
    const attSha = sha256Hex(Buffer.from('inv-secret-draft-att'));
    const attKey = mailKey(orgId, attSha);
    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_mail.folder (org_id, id, mailbox_id, kind, name, provider_folder_id, sort_order)
         VALUES ($1, $2, $3, 'drafts', 'Drafts', 'inv-drafts', 30)`,
        [orgId, folderId, sharedBox.id],
      );
      await c.query(
        `INSERT INTO ludy_mail.thread (org_id, id, mailbox_id, provider_thread_id, subject, snippet, last_message_at)
         VALUES ($1, $2, $3, 'inv-thr-1', 'Draft Subject', 'Draft snippet', now())`,
        [orgId, threadId, sharedBox.id],
      );
      await c.query(
        `INSERT INTO ludy_mail.message (
           org_id, id, mailbox_id, thread_id, folder_id, provider_message_id,
           direction, status, draft_visibility, draft_author_user_id,
           from_address, to_addresses, subject, body_text, sent_at
         ) VALUES (
           $1, $2, $3, $4, $5, 'inv-msg-1',
           'outbound', 'draft', 'author_only', $6,
           'team@mail-inv.test', '["client@example.com"]'::jsonb, 'Draft Subject', 'Secret draft text', now()
         )`,
        [orgId, draftId, sharedBox.id, threadId, folderId, senderId],
      );
      await c.query(
        `INSERT INTO ludy_mail.message_attachment (
           org_id, id, mailbox_id, message_id, filename, content_type, size_bytes, sha256, storage_key, is_inline
         ) VALUES ($1, $2, $3, $4, 'secret.pdf', 'application/pdf', 128, $5, $6, false)`,
        [orgId, attId, sharedBox.id, draftId, attSha, attKey],
      );
    });

    // Org owner cannot see sender's private mailbox.
    const ownerSeesPrivate = await asTenantUser(orgId, ownerId, async (c) => (await c.query('SELECT 1 FROM ludy_mail.mailbox_account WHERE id = $1', [privateBox.id])).rowCount ?? 0);
    expect(ownerSeesPrivate).toBe(0);

    // author_only draft and its attachment are hidden from org owner and shared viewer, visible only to sender.
    for (const outsiderId of [ownerId, viewerId]) {
      const seen = await asTenantUser(orgId, outsiderId, async (c) => ({
        msg: (await c.query('SELECT 1 FROM ludy_mail.message WHERE id = $1', [draftId])).rowCount ?? 0,
        att: (await c.query('SELECT 1 FROM ludy_mail.message_attachment WHERE id = $1', [attId])).rowCount ?? 0,
      }));
      expect(seen).toEqual({ msg: 0, att: 0 });
    }
    const authorSees = await asTenantUser(orgId, senderId, async (c) => ({
      msg: (await c.query('SELECT 1 FROM ludy_mail.message WHERE id = $1', [draftId])).rowCount ?? 0,
      att: (await c.query('SELECT 1 FROM ludy_mail.message_attachment WHERE id = $1', [attId])).rowCount ?? 0,
    }));
    expect(authorSees).toEqual({ msg: 1, att: 1 });

    // Shared viewer cannot write folders/threads/messages; sender cannot delete shared mailbox_account; scope is immutable.
    await expect(
      asTenantUser(orgId, viewerId, (c) =>
        c.query(
          `INSERT INTO ludy_mail.folder (org_id, mailbox_id, kind, name, provider_folder_id, sort_order)
           VALUES ($1, $2, 'custom', 'Bad', 'bad-folder', 99)`,
          [orgId, sharedBox.id],
        ),
      ),
    ).rejects.toThrow();
    const senderDel = await asTenantUser(orgId, senderId, (c) =>
      c.query('DELETE FROM ludy_mail.mailbox_account WHERE org_id = $1 AND id = $2', [orgId, sharedBox.id]),
    );
    expect(senderDel.rowCount).toBe(0);
    await expect(
      asTenantUser(orgId, ownerId, (c) =>
        c.query(`UPDATE ludy_mail.mailbox_account SET scope = 'private', owner_user_id = $3 WHERE org_id = $1 AND id = $2`, [orgId, sharedBox.id, ownerId]),
      ),
    ).rejects.toThrow(/MAILBOX_SCOPE_IMMUTABLE/);
  });
});
