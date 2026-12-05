// SPDX-License-Identifier: AGPL-3.0-only
// The narrow revision of an AI draft a person sent back (#6510, owner decision 2026-12-04, "Cho sửa, phạm vi hẹp"; docs/plan/social.md section 3.8): what the database lets the sealed write context of the Social
// draft scope UPDATE, on top of the insert of a draft that mcp-draft-context.db.test.ts pins.
// - the insert of a draft records the sealed grant on the post (`ai_grant_id`), whatever the statement says;
// - the post: its text (body, title), its revision (one up) and the column derived from the text, only for an AI draft from MCP made by this very grant that is not archived and whose every live channel is sent back
//   for changes (at least one, none in another state; a cancelled channel is history); the database stamps the post's `updated_at` with the transaction time;
// - a channel: its own text, its revision (one up), its content hash and its landing in draft from changes_requested, only for a channel of such an AI draft and only in the transaction that revised the post;
// - never a person's draft, another grant's (even of the same person), an app's own (not MCP) post, an untainted one, a draft in any other state or a mixed one, a post with no channel, any other column or status,
//   a revision that skips or stands still, a channel moved without its post revised in the same transaction, a delete, the versions or the approvals.
// Part of the invariant suite; it imports package code under test, never helpers from outside test/invariant/. Set LUDY_TEST_ADMIN_URL to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime } from '@ludy/kernel-runtime';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const FORBIDDEN = /AGENT_FORBIDDEN|AGENT_LEASE_REQUIRED|permission denied/;
const HASH = `sha256:${'a'.repeat(64)}`;
const NEW_HASH = `sha256:${'b'.repeat(64)}`;

suite('the sealed write context revises an AI draft a person sent back, and only that (#6510)', () => {
  const dbName = `ludy_test_mcp_social_revise_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let orgId = '';
  const pools: pg.Pool[] = [];
  const users = { owner: '', admin: '', other: '' };
  const conns: string[] = [];

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }
  const asApp = async () => {
    const url = new URL(adminUrl);
    url.username = dbIds ? dbIds.roleName('ludy_app') : 'ludy_app';
    url.password = 'test-app-pw';
    const c = createDbClient({ connectionString: url.toString() }, dbIds);
    await c.connect();
    return c;
  };
  // The grant the next seeded drafts are made by (the last one a test made, unless a seed names another).
  let lastGrant = '';
  async function grant(user: string) {
    const id = randomUUID();
    lastGrant = id;
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by)
         VALUES ($1, $2, $3, $5, 'Test client', 'client.example.com', ARRAY['ludy.read', 'ludy.social.draft'], $4, now(), now() + interval '30 days', $3)`,
        [orgId, id, user, `oauth-${id}`, `client-${id}`],
      ),
    );
    return id;
  }
  // One transaction of the API login that has entered the write context of a grant; each statement `fn` tries runs in a savepoint, and its result is null or the error message.
  async function inWrite<T>(grantId: string, fn: (attempt: (sql: string, params?: unknown[]) => Promise<string | null>, read: (sql: string, params?: unknown[]) => Promise<Array<Record<string, unknown>>>) => Promise<T>): Promise<T> {
    const c = await asApp();
    try {
      await c.query('BEGIN');
      await c.query(`SELECT ludy_kernel.enter_mcp_company_draft_context($1::uuid, $2::uuid)`, [orgId, grantId]);
      let n = 0;
      const attempt = async (sql: string, params: unknown[] = []) => {
        const sp = `sp_${n++}`;
        await c.query(`SAVEPOINT ${sp}`);
        try {
          await c.query(sql, params);
          await c.query(`RELEASE SAVEPOINT ${sp}`);
          return null;
        } catch (error) {
          await c.query(`ROLLBACK TO SAVEPOINT ${sp}`);
          return (error as Error).message;
        }
      };
      const read = async (sql: string, params: unknown[] = []) => (await c.query(sql, params)).rows as Array<Record<string, unknown>>;
      return await fn(attempt, read);
    } finally {
      await c.query('ROLLBACK').catch(() => {});
      await c.end();
    }
  }

  interface Seed {
    origin?: string;
    actor?: string;
    tainted?: boolean;
    author?: string;
    archived?: boolean;
    grant?: string;
    // The status of each channel, in order.
    channels: readonly string[];
  }
  // A post and its channels, made by the superuser (no guard) as the reviewer's decision left them.
  async function seed(s: Seed): Promise<{ postId: string; variantIds: string[] }> {
    const postId = randomUUID();
    const variantIds: string[] = [];
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_social.post (org_id, id, body, title, origin, actor_origin, tainted, author_user_id, archived_at, archived_by, ai_grant_id) VALUES ($1, $2, 'Bản nháp', 'Tiêu đề', $3, $4, $5, $6, ${s.archived ? 'now()' : 'NULL'}, ${s.archived ? '$6' : 'NULL'}, $7)`,
        [orgId, postId, s.origin ?? 'ai', s.actor ?? 'mcp', s.tainted ?? true, s.author ?? users.owner, s.grant ?? lastGrant],
      );
      for (const [i, status] of s.channels.entries()) {
        const id = randomUUID();
        variantIds.push(id);
        await c.query(`INSERT INTO ludy_social.post_variant (org_id, id, post_id, channel_connection_id, provider, position, status, content_hash) VALUES ($1, $2, $3, $4, 'sandbox', $5, $6, $7)`, [orgId, id, postId, conns[i % conns.length], i, status, HASH]);
      }
    });
    return { postId, variantIds };
  }

  beforeAll(async () => {
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();
    const base = new URL(ADMIN);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);
    const url = new URL(adminUrl);
    url.username = dbIds ? dbIds.roleName('ludy_app') : 'ludy_app';
    url.password = 'test-app-pw';
    const pool = createDbPool({ connectionString: url.toString(), max: 4 }, dbIds);
    pools.push(pool);
    const db = createDb(pool);
    const runtime = new Runtime(db, { manifests: TEST_MANIFESTS }).register({ commands: [...kernelCommands], queries: [...kernelQueries({ inboundDomain: 'in.test' })] });
    for (const key of Object.keys(users) as Array<keyof typeof users>) {
      users[key] = await upsertIdentity(db, { issuer: 'mcp-social-revise', subject: key, email: `${key}@mcp-social-revise.test`, name: null });
    }
    orgId = (await createOrg(runtime, { type: 'user', userId: users.owner, aal: 'aal1' }, 'Org A')).orgId;
    await admin(async (c) => {
      await c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin')`, [orgId, users.admin]);
      for (const n of [1, 2, 3]) {
        const id = randomUUID();
        conns.push(id);
        await c.query(`INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by) VALUES ($1, $2, 'sandbox', $3, $4, $5)`, [orgId, id, `acct-revise-${n}`, `Kênh ${n}`, users.owner]);
      }
    });
  }, 180_000);

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  const postText = (postId: string, extra = '') => ({ sql: `UPDATE ludy_social.post SET body = 'Bản mới', title = 'Tiêu đề mới', revision = revision + 1, updated_at = now()${extra} WHERE org_id = $1 AND id = $2`, params: [orgId, postId] });
  const variantBack = (variantId: string, set = `body = 'Kênh mới', title = 'T', content_hash = '${NEW_HASH}', revision = revision + 1, status = 'draft', updated_at = now()`) => ({
    sql: `UPDATE ludy_social.post_variant SET ${set} WHERE org_id = $1 AND id = $2`,
    params: [orgId, variantId],
  });

  it('lets the grantor revise the text of its own sent-back AI draft: the post first, then each channel back to draft', async () => {
    const g = await grant(users.owner);
    const sent = await seed({ channels: ['changes_requested', 'changes_requested'] });
    // A cancelled channel is history and does not stop the revision.
    const withHistory = await seed({ channels: ['changes_requested', 'cancelled'] });
    await inWrite(g, async (attempt) => {
      expect(await attempt(postText(sent.postId).sql, postText(sent.postId).params)).toBeNull();
      for (const v of sent.variantIds) expect(await attempt(variantBack(v).sql, variantBack(v).params)).toBeNull();
      expect(await attempt(postText(withHistory.postId).sql, postText(withHistory.postId).params)).toBeNull();
      expect(await attempt(variantBack(withHistory.variantIds[0] as string).sql, variantBack(withHistory.variantIds[0] as string).params)).toBeNull();
      // Only a channel's own text and title: the post's text may stay as it is.
      const one = await seed({ channels: ['changes_requested'] });
      // A revision of a channel's text alone still revises the post first (its revision goes up), which is what lets the channel land.
      expect(await attempt(postText(one.postId).sql, postText(one.postId).params)).toBeNull();
      const own = variantBack(one.variantIds[0] as string, `body = 'Riêng', content_hash = '${NEW_HASH}', revision = revision + 1, status = 'draft', updated_at = now()`);
      expect(await attempt(own.sql, own.params)).toBeNull();
    });
  });

  it('refuses the post update for a person\'s draft, another grantor\'s, another grant\'s of the same person, an app\'s own, an untainted one, an archived one, and a draft that is not sent back in every channel', async () => {
    const other = await grant(users.owner);
    const g = await grant(users.owner);
    const cases: Array<[string, { postId: string }]> = [
      ['another grant\'s draft, of the same person', await seed({ grant: other, channels: ['changes_requested'] })],
      ['a draft recorded against a grant that is not this one', await seed({ grant: randomUUID(), channels: ['changes_requested'] })],
      ['a person\'s draft', await seed({ origin: 'human', actor: 'ui', tainted: false, channels: ['changes_requested'] })],
      ['an app\'s own AI post', await seed({ actor: 'ui', channels: ['changes_requested'] })],
      ['another grantor\'s draft', await seed({ author: users.admin, channels: ['changes_requested'] })],
      ['an archived draft', await seed({ archived: true, channels: ['changes_requested'] })],
      ['a draft that was never sent back', await seed({ channels: ['draft'] })],
      ['a draft in review', await seed({ channels: ['in_review'] })],
      ['an approved draft', await seed({ channels: ['approved'] })],
      ['a rejected draft', await seed({ channels: ['rejected'] })],
      ['a scheduled draft', await seed({ channels: ['scheduled'] })],
      ['a mixed draft: one channel sent back, one back in draft', await seed({ channels: ['changes_requested', 'draft'] })],
      ['a mixed draft: one channel sent back, one approved', await seed({ channels: ['changes_requested', 'approved'] })],
      ['a draft with no channel', await seed({ channels: [] })],
      ['a draft whose only channel is cancelled', await seed({ channels: ['cancelled'] })],
    ];
    const mine = await seed({ channels: ['changes_requested'] });
    await inWrite(g, async (attempt) => {
      for (const [label, p] of cases) {
        const q = postText(p.postId);
        expect(await attempt(q.sql, q.params), label).toMatch(FORBIDDEN);
      }
      // The control: the same statement on a draft this grant made goes through.
      expect(await attempt(postText(mine.postId).sql, postText(mine.postId).params)).toBeNull();
    });
    // And the other grant of the same person is refused on this grant's draft.
    await inWrite(other, async (attempt) => {
      const q = postText(mine.postId);
      expect(await attempt(q.sql, q.params), 'the first grant\'s draft').toMatch(FORBIDDEN);
    });
  });

  it('refuses every other column, status and shape of a post update, even for the sent-back draft', async () => {
    const g = await grant(users.owner);
    const sent = await seed({ channels: ['changes_requested'] });
    await inWrite(g, async (attempt) => {
      const p = sent.postId;
      for (const [label, set] of [
        ['a status', `status = 'scheduled', revision = revision + 1`],
        ['an approved status', `status = 'approved', revision = revision + 1`],
        ['a planned time', `scheduled_at = now(), revision = revision + 1`],
        ['a time zone', `time_zone = 'Asia/Tokyo', revision = revision + 1`],
        ['a link', `link_url = 'https://example.com/x', revision = revision + 1`],
        ['an assignee', `assignee_user_id = '${users.admin}', revision = revision + 1`],
        ['a due time', `due_at = now(), revision = revision + 1`],
        ['an archive', `archived_at = now(), revision = revision + 1`],
        ['the author', `author_user_id = '${users.admin}', revision = revision + 1`],
        ['the origin', `origin = 'human', revision = revision + 1`],
        ['the AI mark', `tainted = false, revision = revision + 1`],
        ['the app mark', `actor_origin = 'ui', revision = revision + 1`],
        ['a recurrence', `recurrence = '{"every":"week"}'::jsonb, revision = revision + 1`],
        ['an evergreen period', `evergreen_days = 30, revision = revision + 1`],
        ['text variations', `text_variations = '["v"]'::jsonb, revision = revision + 1`],
        ['a revision that stands still', `body = 'Mới'`],
        ['a revision that skips', `body = 'Mới', revision = revision + 2`],
        ['a revision that goes back', `body = 'Mới', revision = revision - 1`],
      ] as const) {
        expect(await attempt(`UPDATE ludy_social.post SET ${set} WHERE org_id = $1 AND id = $2`, [orgId, p]), label).toMatch(FORBIDDEN);
      }
      expect(await attempt(`DELETE FROM ludy_social.post WHERE org_id = $1 AND id = $2`, [orgId, p])).toMatch(FORBIDDEN);
    });
  });

  it('refuses the channel update unless it is the landing of a sent-back channel of such a draft, text and hash only', async () => {
    const g = await grant(users.owner);
    const sent = await seed({ channels: ['changes_requested', 'changes_requested', 'changes_requested'] });
    const human = await seed({ origin: 'human', actor: 'ui', tainted: false, channels: ['changes_requested'] });
    const other = await seed({ author: users.admin, channels: ['changes_requested'] });
    const inDraft = await seed({ channels: ['draft'] });
    const archived = await seed({ archived: true, channels: ['changes_requested'] });
    const uiAi = await seed({ actor: 'ui', channels: ['changes_requested'] });
    // A post where a person sent one channel back and approved another: the sealed context does not write its channels.
    const mixed = await seed({ channels: ['changes_requested', 'approved'] });
    // A person edited one channel (it is a draft again) and the other is still sent back: neither the post nor the other channel may be moved by the guard alone.
    const halfEdited = await seed({ channels: ['changes_requested', 'draft'] });
    const otherGrant = await seed({ grant: await grant(users.owner), channels: ['changes_requested'] });
    lastGrant = g;
    await inWrite(g, async (attempt) => {
      for (const [label, v] of [
        ['a draft whose other channel a person already edited', halfEdited],
        ['another grant\'s draft, of the same person', otherGrant],
        ['a draft with a channel that is not sent back', mixed],
        ['a person\'s draft', human],
        ['another grantor\'s draft', other],
        ['a channel that is already a draft', inDraft],
        ['an archived draft', archived],
        ['an app\'s own AI post', uiAi],
      ] as const) {
        const q = variantBack(v.variantIds[0] as string);
        expect(await attempt(q.sql, q.params), label).toMatch(FORBIDDEN);
      }
      const v = sent.variantIds[0] as string;
      // Even for this grant's own sent-back draft a channel cannot land back in draft unless its post was revised in the same transaction.
      const landing = variantBack(v);
      expect(await attempt(landing.sql, landing.params), 'a channel with the post not revised in this transaction').toMatch(FORBIDDEN);
      expect(await attempt(postText(halfEdited.postId).sql, postText(halfEdited.postId).params), 'the post of a half-edited draft').toMatch(FORBIDDEN);
      const pt = postText(sent.postId);
      expect(await attempt(pt.sql, pt.params)).toBeNull();
      for (const [label, set] of [
        ['a status other than draft', `body = 'x', content_hash = '${NEW_HASH}', revision = revision + 1, status = 'approved'`],
        ['in review', `body = 'x', content_hash = '${NEW_HASH}', revision = revision + 1, status = 'in_review'`],
        ['scheduled', `body = 'x', content_hash = '${NEW_HASH}', revision = revision + 1, status = 'scheduled'`],
        ['the same status', `body = 'x', content_hash = '${NEW_HASH}', revision = revision + 1`],
        ['a planned time', `status = 'draft', revision = revision + 1, scheduled_at = now()`],
        ['a queue slot', `status = 'draft', revision = revision + 1, queue_slot_at = now()`],
        ['a link of its own', `status = 'draft', revision = revision + 1, link_url = 'https://example.com/x'`],
        ['media', `status = 'draft', revision = revision + 1, media = '[]'::jsonb`],
        ['settings', `status = 'draft', revision = revision + 1, settings = '{"firstComment":"x"}'::jsonb`],
        ['a frozen text', `status = 'draft', revision = revision + 1, content_frozen = true`],
        ['an error code', `status = 'draft', revision = revision + 1, error_code = 'E'`],
        ['a platform id', `status = 'draft', revision = revision + 1, external_post_id = 'p1'`],
        ['another channel', `status = 'draft', revision = revision + 1, channel_connection_id = '${conns[1]}'`],
        ['another position', `status = 'draft', revision = revision + 1, position = 9`],
        ['another post', `status = 'draft', revision = revision + 1, post_id = '${human.postId}'`],
        ['a revision that stands still', `status = 'draft', body = 'x'`],
        ['a revision that skips', `status = 'draft', body = 'x', revision = revision + 2`],
      ] as const) {
        expect(await attempt(`UPDATE ludy_social.post_variant SET ${set} WHERE org_id = $1 AND id = $2`, [orgId, v]), label).toMatch(FORBIDDEN);
      }
      expect(await attempt(`DELETE FROM ludy_social.post_variant WHERE org_id = $1 AND id = $2`, [orgId, v])).toMatch(FORBIDDEN);
      // The control: after the post, the same landing goes through.
      expect(await attempt(landing.sql, landing.params)).toBeNull();
      // The versions and the approvals are not the revision's to write.
      expect(await attempt(`INSERT INTO ludy_social.post_version (org_id, post_id, number, revision, body, title, media, variants) VALUES ($1, $2, 1, 1, 'b', NULL, '[]', '[]')`, [orgId, sent.postId])).toMatch(FORBIDDEN);
      expect(
        await attempt(`INSERT INTO ludy_social.post_approval (org_id, post_id, variant_id, revision, content_hash, decision, decided_by, actor_origin, snapshot) VALUES ($1, $2, $3, 1, 'h', 'approved', $4, 'mcp', '{}')`, [orgId, sent.postId, v, users.owner]),
      ).toMatch(FORBIDDEN);
    });
  });

  it('records the sealed grant on the draft it inserts, whatever the statement names, and nothing else may set it', async () => {
    const g = await grant(users.owner);
    await inWrite(g, async (attempt, read) => {
      // The statement names no grant, another grant, or a null: the row carries the sealed grant's id all the same.
      for (const named of ['DEFAULT', `'${randomUUID()}'::uuid`, 'NULL']) {
        const id = randomUUID();
        expect(await attempt(`INSERT INTO ludy_social.post (org_id, id, body, origin, actor_origin, tainted, author_user_id, ai_grant_id) VALUES ($1, $2, 'x', 'ai', 'mcp', true, $3, ${named})`, [orgId, id, users.owner]), named).toBeNull();
        expect((await read(`SELECT ai_grant_id FROM ludy_social.post WHERE org_id = $1 AND id = $2`, [orgId, id]))[0]?.ai_grant_id, named).toBe(g);
      }
      // The grant of a draft is never the revision's to change.
      const mine = await seed({ channels: ['changes_requested'] });
      const q = postText(mine.postId, `, ai_grant_id = '${randomUUID()}'`);
      expect(await attempt(q.sql, q.params)).toMatch(FORBIDDEN);
    });
  });

  it('inserts a channel only into a draft this very grant made: another grant of the same person cannot add one to it', async () => {
    const other = await grant(users.owner);
    const g = await grant(users.owner);
    const theirs = await seed({ grant: other, channels: ['draft'] });
    const mine = await seed({ grant: g, channels: ['draft'] });
    const add = (postId: string) => ({ sql: `INSERT INTO ludy_social.post_variant (org_id, post_id, channel_connection_id, provider, position, content_hash) VALUES ($1, $2, $3, 'sandbox', 5, '${HASH}')`, params: [orgId, postId, conns[1]] });
    await inWrite(g, async (attempt) => {
      expect(await attempt(add(theirs.postId).sql, add(theirs.postId).params), 'another grant\'s draft').toMatch(FORBIDDEN);
      // The control: the same statement on this grant's own draft goes through.
      expect(await attempt(add(mine.postId).sql, add(mine.postId).params)).toBeNull();
    });
  });

  it('is the grantor\'s alone: a grant of another person revises none of the first person\'s drafts', async () => {
    const g = await grant(users.admin);
    const sent = await seed({ channels: ['changes_requested'] });
    await inWrite(g, async (attempt) => {
      const q = postText(sent.postId);
      expect(await attempt(q.sql, q.params)).toMatch(FORBIDDEN);
      const v = variantBack(sent.variantIds[0] as string);
      expect(await attempt(v.sql, v.params)).toMatch(FORBIDDEN);
    });
  });
});
