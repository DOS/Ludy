// SPDX-License-Identifier: AGPL-3.0-only
// Uy revises its own sent-back Email campaign draft over MCP (#6590, owner decision 2026-12-05, "Cho làm, phạm vi hẹp"; docs/plan/email.md), pinned from the database up:
// - the insert of a campaign draft through `email.mcp.campaign_draft_save` records the sealed grant in `campaign.ai_grant_id` (a person's draft and an AI draft made before the column keep NULL);
// - the guard (`agent_write_guard`) lets the sealed `mcp_engage_write` context UPDATE exactly the subject and blocks of a campaign draft that this very grant made, while it is sent back (the latest decision on it is a
//   rejection of the revision before the current one), with the content hash, the revision one up and the grantor as the editor: never another grant's draft (even of the same person), a person's draft, another grantor's, an
//   older AI draft with no grant, a draft that is not sent back, any other column (audience, topic, sender, reply-to, language, name, preheader, status, schedule, the AI mark, the grant, the creator), a revision that skips
//   or stands still, an editor that is not the grantor, a delete, or the approvals;
// - the command refuses the same with its own errors, writes through the screen's writer (a new hash, a revision one up), and a second revision of the same round is refused (the revision is one past the decision again);
// - the definer read `ludy_kernel.mcp_email_latest_decisions()` (the approvals table stays closed to an agent context) answers only the latest decision of the asking grant's own AI drafts that are still drafts;
// - the read `email.mcp.change_requests` answers exactly the sent-back drafts of the asking grant, with the latest round's note as one plain line, and never who decided, the decision's snapshot or hash, another grant's or
//   a person's draft, or another org's rows; a grant without the Engage write scope, a member-bound grant and a browser session are refused.
// Part of the invariant suite; it imports package code under test, never helpers from outside test/invariant/. Set LUDY_TEST_ADMIN_URL to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { DomainError, Runtime, type UserActor } from '@ludy/kernel-runtime';
import { emailCommands, emailQueries } from '@ludy/mod-email';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';
import { contextToken } from './fixtures/context-token.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const FORBIDDEN = /AGENT_FORBIDDEN|permission denied|CAMPAIGN_/;
const ENGAGE = 'ludy.engage.write';
const HASH = 'b'.repeat(64);
const SNAPSHOT_CANARY = 'CANARY-SNAPSHOT-6590';
const READ_KEYS = ['blocks', 'id', 'name', 'note', 'noteTruncated', 'revision', 'sentBackAt', 'subject'];
const NEW_BLOCKS = [{ type: 'text', text: 'Nội dung đã sửa theo ghi chú' }];

type Row = Record<string, unknown>;

suite('Uy revises its own sent-back Email campaign draft, and only that (#6590)', () => {
  const dbName = `ludy_test_mcp_email_revise_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  const pools: pg.Pool[] = [];
  let runtime!: Runtime;
  let orgA = '';
  let orgB = '';
  const users: Record<string, string> = {};
  const ids: Record<string, string> = {};

  const asUser = (who: string): UserActor => ({ type: 'user', userId: users[who]!, sessionId: randomUUID(), aal: 'aal1' });
  const asGrantActor = (who: string, grantId: string, scopes: readonly string[] = ['ludy.read', ENGAGE], kind: 'company' | 'member' = 'company'): UserActor => ({
    type: 'user',
    userId: users[who]!,
    aal: 'aal1',
    mcp: { grantId, clientId: 'client-1', clientName: 'Test MCP Client', scopes, kind },
  });

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }
  const sqlAdmin = <R extends pg.QueryResultRow = pg.QueryResultRow>(text: string, params: unknown[] = []) => admin((c) => c.query<R>(text, params));
  const exec = async <T = Row>(org: string, who: string, command: string, input: unknown): Promise<T> => runtime.execute<T>(command, input, { actor: asUser(who), orgId: org });

  async function insertGrant(org: string, who: string, scopes: readonly string[] = ['ludy.read', ENGAGE], kind: 'company' | 'member' = 'company'): Promise<string> {
    const id = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
       VALUES ($1, $2, $3, $4, 'Test MCP Client', 'mcp.example.com', $5::text[], $6, clock_timestamp(), now() + interval '30 days', $3, $7, ${kind === 'member' ? '$3' : 'NULL'})`,
      [org, id, users[who], `client-${id}`, scopes, `oauth-${id}`, kind],
    );
    return id;
  }

  // One transaction of the API login that has entered the write context of a grant; each statement `fn` tries runs in a savepoint, and its result is null or the error message.
  async function inWrite<T>(grantId: string, fn: (attempt: (sql: string, params?: unknown[]) => Promise<string | null>, read: (sql: string, params?: unknown[]) => Promise<Row[]>) => Promise<T>): Promise<T> {
    const url = new URL(adminUrl);
    url.username = dbIds ? dbIds.roleName('ludy_app') : 'ludy_app';
    url.password = 'test-app-pw';
    const c = createDbClient({ connectionString: url.toString() }, dbIds);
    await c.connect();
    try {
      await c.query('BEGIN');
      await c.query(`SELECT ludy_kernel.enter_mcp_company_write_context($1::uuid, $2::uuid, $3::text)`, [orgA, grantId, ENGAGE]);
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
      const read = async (sql: string, params: unknown[] = []) => (await c.query(sql, params)).rows as Row[];
      return await fn(attempt, read);
    } finally {
      await c.query('ROLLBACK').catch(() => {});
      await c.end();
    }
  }

  async function refusal(promise: Promise<unknown>): Promise<DomainError> {
    try {
      await promise;
    } catch (err) {
      expect(err).toBeInstanceOf(DomainError);
      return err as DomainError;
    }
    throw new Error('expected a refusal');
  }

  interface Seed {
    grant?: string | null;
    // Who made it: created_by (the grantor by default).
    by?: string;
    aiDrafted?: boolean;
    org?: string;
    // The rejections it went through, oldest first: each is a reason; the campaign ends one revision past the last. Empty: never sent back.
    rejections?: readonly string[];
    // A person edited it after the last rejection (a second revision bump).
    editedSince?: boolean;
    // A person submitted it again after the rejection.
    status?: string;
    decidedBy?: string;
  }
  let lastGrant = '';
  // A campaign as the reviewer's decisions left it, made by the superuser (no guard): created by a person through the screen's command, then shaped.
  async function seed(s: Seed = {}): Promise<{ id: string; revision: number }> {
    const org = s.org ?? orgA;
    const who = org === orgA ? 'owner' : 'foreign';
    const topic = org === orgA ? ids.topicA! : ids.topicB!;
    const list = org === orgA ? ids.listA! : ids.listB!;
    const made = await exec<{ id: string }>(org, who, 'email.campaign.create', {
      name: `Chiến dịch ${randomUUID().slice(0, 8)}`,
      topicId: topic,
      audienceId: list,
      locale: 'vi',
      fromLocalPart: 'news',
      subject: 'Ưu đãi ban đầu',
      preheader: 'Tóm tắt',
      blocks: [{ type: 'text', text: 'Nội dung ban đầu' }],
    });
    const grant = s.grant === undefined ? lastGrant : s.grant;
    await sqlAdmin(`UPDATE ludy_email.campaign SET ai_drafted = $3, ai_grant_id = $4, created_by = $5 WHERE org_id = $1 AND id = $2`, [org, made.id, s.aiDrafted ?? true, grant, users[s.by ?? who]]);
    for (const reason of s.rejections ?? []) {
      await sqlAdmin(
        `INSERT INTO ludy_email.campaign_approval (org_id, campaign_id, revision, content_hash, decision, decided_by, reason, snapshot)
         SELECT $1, $2, c.revision, c.content_hash, 'rejected', $3, $4, jsonb_build_object('canary', $5::text) FROM ludy_email.campaign c WHERE c.org_id = $1 AND c.id = $2`,
        [org, made.id, users[s.decidedBy ?? 'admin'], reason, SNAPSHOT_CANARY],
      );
      await sqlAdmin(`UPDATE ludy_email.campaign SET revision = revision + 1 WHERE org_id = $1 AND id = $2`, [org, made.id]);
    }
    if (s.editedSince) await sqlAdmin(`UPDATE ludy_email.campaign SET revision = revision + 1 WHERE org_id = $1 AND id = $2`, [org, made.id]);
    if (s.status) await sqlAdmin(`UPDATE ludy_email.campaign SET status = $3 WHERE org_id = $1 AND id = $2`, [org, made.id, s.status]);
    const { rows } = await sqlAdmin<{ revision: number }>(`SELECT revision FROM ludy_email.campaign WHERE org_id = $1 AND id = $2`, [org, made.id]);
    return { id: made.id, revision: rows[0]!.revision };
  }
  const grantOf = async (who = 'owner', scopes?: readonly string[]) => {
    lastGrant = await insertGrant(orgA, who, scopes);
    return lastGrant;
  };
  const state = async (id: string) => (await sqlAdmin<Row>(`SELECT subject, blocks, content_hash, revision, status, updated_by, ai_grant_id FROM ludy_email.campaign WHERE org_id = $1 AND id = $2`, [orgA, id])).rows[0]!;

  const revise = (id: string, set = `subject = 'Tiêu đề mới', blocks = '[{"type":"text","text":"mới"}]'::jsonb, content_hash = '${HASH}', revision = revision + 1, updated_by = $3, updated_at = now()`) => ({
    sql: `UPDATE ludy_email.campaign SET ${set} WHERE org_id = $1 AND id = $2`,
    params: set.includes('$3') ? [orgA, id, users.owner] : [orgA, id],
  });

  beforeAll(async () => {
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.query(`REVOKE TEMPORARY ON DATABASE ${dbName} FROM PUBLIC`);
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
    const pool = createDbPool({ connectionString: url.toString(), max: 5 }, dbIds);
    pools.push(pool);
    const db = createDb(pool);
    runtime = new Runtime(db, { manifests: TEST_MANIFESTS }).register({ commands: [...kernelCommands, ...emailCommands], queries: [...kernelQueries({ inboundDomain: null }), ...emailQueries] });
    for (const key of ['owner', 'admin', 'member', 'foreign']) {
      users[key] = await upsertIdentity(db, { issuer: 'mcp-email-revise', subject: key, email: `${key}@mcp-email-revise.test`, name: `User ${key}` });
    }
    orgA = (await createOrg(runtime, asUser('owner'), 'Cong ty Email Revise A')).orgId;
    orgB = (await createOrg(runtime, asUser('foreign'), 'Cong ty Email Revise B')).orgId;
    await sqlAdmin(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member')`, [orgA, users.admin, users.member]);
    await sqlAdmin('UPDATE ludy_kernel.tenant SET mcp_member_grants = true WHERE org_id = $1', [orgA]);
    for (const [org, who, tag] of [[orgA, 'owner', 'A'], [orgB, 'foreign', 'B']] as const) {
      const topic = await exec<{ id: string }>(org, who, 'email.topic.create', { name: `Chủ đề ${tag}`, preferenceText: 'Nhận tin', isDefault: true });
      const list = await exec<{ id: string }>(org, who, 'email.audience.create', { kind: 'list', name: `Tệp ${tag}`, description: 'Tệp thử' });
      ids[`topic${tag}`] = topic.id;
      ids[`list${tag}`] = list.id;
    }
  }, 240_000);

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  describe('the insert records the grant', () => {
    it('stamps the sealed grant on a draft saved through the command, and leaves a person\'s draft and an old AI draft with none', async () => {
      const g = await grantOf();
      const saved = await runtime.execute<{ id: string }>(
        'email.mcp.campaign_draft_save',
        { name: 'Bản nháp của Uy', topicId: ids.topicA, audienceId: ids.listA, subject: 'Ưu đãi của Uy', blocks: [{ type: 'text', text: 'Xin chào' }] },
        { actor: asGrantActor('owner', g), orgId: orgA },
      );
      expect((await state(saved.id)).ai_grant_id).toBe(g);
      const person = await exec<{ id: string }>(orgA, 'owner', 'email.campaign.create', { name: 'Của người', topicId: ids.topicA, audienceId: ids.listA, subject: 'Tiêu đề', blocks: [{ type: 'text', text: 'x' }] });
      expect((await state(person.id)).ai_grant_id).toBeNull();
    });

    it('clears a grant that a person\'s or a worker\'s insert carries: only the sealed MCP insert records one', async () => {
      const g = await grantOf();
      const made = await exec<{ id: string }>(orgA, 'owner', 'email.campaign.create', { name: 'Gốc', topicId: ids.topicA, audienceId: ids.listA, subject: 'Tiêu đề', blocks: [{ type: 'text', text: 'x' }] });
      const { rows } = await sqlAdmin<{ ai_grant_id: string | null }>(
        `INSERT INTO ludy_email.campaign
         SELECT (jsonb_populate_record(NULL::ludy_email.campaign, to_jsonb(c) || jsonb_build_object('id', gen_random_uuid(), 'name', 'Bản sao ' || gen_random_uuid()::text, 'ai_grant_id', $3::uuid))).*
         FROM ludy_email.campaign c WHERE c.org_id = $1 AND c.id = $2 RETURNING ai_grant_id`,
        [orgA, made.id, g],
      );
      expect(rows[0]!.ai_grant_id).toBeNull();
    });
  });

  describe('the guard', () => {
    it('lets the grantor revise the subject and blocks of its own sent-back AI draft, once per round', async () => {
      const g = await grantOf();
      const sent = await seed({ rejections: ['Sửa tiêu đề'] });
      await inWrite(g, async (attempt) => {
        expect(await attempt(revise(sent.id).sql, revise(sent.id).params)).toBeNull();
        // The same round cannot be revised twice: the revision is one past the decision again.
        const again = revise(sent.id, `subject = 'Lại', content_hash = '${HASH}', revision = revision + 1, updated_by = $3, updated_at = now()`);
        expect(await attempt(again.sql, again.params)).toMatch(FORBIDDEN);
      });
    });

    it('refuses the update for another grant\'s draft of the same person, a draft with no grant, a person\'s draft, another grantor\'s, and a draft that is not sent back', async () => {
      const other = await grantOf();
      const g = await grantOf();
      const cases: Array<[string, { id: string }]> = [
        ['another grant\'s draft, of the same person', await seed({ grant: other, rejections: ['x'] })],
        ['a draft recorded against a grant that is not this one', await seed({ grant: randomUUID(), rejections: ['x'] })],
        ['an older AI draft with no grant', await seed({ grant: null, rejections: ['x'] })],
        ['a person\'s draft', await seed({ aiDrafted: false, grant: null, rejections: ['x'] })],
        ['a person\'s draft marked with this grant', await seed({ aiDrafted: false, grant: g, rejections: ['x'] })],
        ['another grantor\'s draft', await seed({ grant: g, by: 'admin', rejections: ['x'] })],
        ['a draft never sent back', await seed({ grant: g })],
        ['a draft a person edited after it was sent back', await seed({ grant: g, rejections: ['x'], editedSince: true })],
        ['a draft in review again', await seed({ grant: g, rejections: ['x'], status: 'in_review' })],
        ['an approved draft', await seed({ grant: g, rejections: ['x'], status: 'approved' })],
        ['a scheduled draft', await seed({ grant: g, rejections: ['x'], status: 'scheduled' })],
      ];
      await inWrite(g, async (attempt) => {
        for (const [label, c] of cases) expect(await attempt(revise(c.id).sql, revise(c.id).params), label).toMatch(FORBIDDEN);
      });
    });

    it('refuses a decision that is not a rejection of the revision just before the current one: an approval, an older round, or none', async () => {
      const g = await grantOf();
      const approved = await seed({ grant: g, rejections: [] });
      await sqlAdmin(
        `INSERT INTO ludy_email.campaign_approval (org_id, campaign_id, revision, content_hash, decision, decided_by, snapshot) SELECT $1, $2, c.revision, c.content_hash, 'approved', $3, '{}'::jsonb FROM ludy_email.campaign c WHERE c.org_id = $1 AND c.id = $2`,
        [orgA, approved.id, users.admin],
      );
      await sqlAdmin(`UPDATE ludy_email.campaign SET revision = revision + 1 WHERE org_id = $1 AND id = $2`, [orgA, approved.id]);
      const older = await seed({ grant: g, rejections: ['vòng một'], editedSince: true });
      await inWrite(g, async (attempt) => {
        expect(await attempt(revise(approved.id).sql, revise(approved.id).params), 'sent back by an approval').toMatch(FORBIDDEN);
        expect(await attempt(revise(older.id).sql, revise(older.id).params), 'an older round').toMatch(FORBIDDEN);
      });
    });

    it('refuses every other column, even beside the text, and a revision that skips or stands still, an editor that is not the grantor, a delete and the approvals', async () => {
      const g = await grantOf();
      const base = `content_hash = '${HASH}', updated_by = $3, updated_at = now()`;
      const bads: Array<[string, string]> = [
        ['the name', `name = 'Đổi tên', subject = 'S', revision = revision + 1, ${base}`],
        ['the audience', `audience_id = '${ids.listB}', subject = 'S', revision = revision + 1, ${base}`],
        ['the topic', `topic_id = '${ids.topicB}', subject = 'S', revision = revision + 1, ${base}`],
        ['the language', `locale = 'en', subject = 'S', revision = revision + 1, ${base}`],
        ['the sender', `from_local_part = 'khac', subject = 'S', revision = revision + 1, ${base}`],
        ['the reply-to', `reply_to = 'a@example.test', subject = 'S', revision = revision + 1, ${base}`],
        ['the preheader', `preheader = 'Khác', subject = 'S', revision = revision + 1, ${base}`],
        ['the status', `status = 'in_review', subject = 'S', revision = revision + 1, ${base}`],
        ['the schedule', `scheduled_at = now() + interval '1 day', subject = 'S', revision = revision + 1, ${base}`],
        ['the AI mark', `ai_drafted = false, subject = 'S', revision = revision + 1, ${base}`],
        ['the grant', `ai_grant_id = '${randomUUID()}', subject = 'S', revision = revision + 1, ${base}`],
        ['the creator', `created_by = '${users.admin}', subject = 'S', revision = revision + 1, ${base}`],
        ['a count', `total_recipients = 5, subject = 'S', revision = revision + 1, ${base}`],
        ['a revision that skips', `subject = 'S', revision = revision + 2, ${base}`],
        ['a revision that stands still', `subject = 'S', ${base}`],
        ['an editor that is not the grantor', `subject = 'S', revision = revision + 1, content_hash = '${HASH}', updated_by = '${users.admin}', updated_at = now()`],
      ];
      await inWrite(g, async (attempt) => {
        for (const [label, set] of bads) {
          const c = await seed({ grant: g, rejections: ['x'] });
          const u = revise(c.id, set);
          expect(await attempt(u.sql, u.params), label).toMatch(FORBIDDEN);
        }
        const c = await seed({ grant: g, rejections: ['x'] });
        expect(await attempt('DELETE FROM ludy_email.campaign WHERE org_id = $1 AND id = $2', [orgA, c.id]), 'a delete').toMatch(FORBIDDEN);
        expect(await attempt(`INSERT INTO ludy_email.campaign_approval (org_id, campaign_id, revision, content_hash, decision, decided_by) VALUES ($1, $2, 1, '${HASH}', 'approved', $3)`, [orgA, c.id, users.owner]), 'an approval').toMatch(/FORBIDDEN|permission denied|violates|CAMPAIGN_|AGENT_/);
      });
      // Nothing of the above landed.
      const { rows } = await sqlAdmin<{ n: string }>(`SELECT count(*)::text AS n FROM ludy_email.campaign WHERE org_id = $1 AND subject = 'S'`, [orgA]);
      expect(rows[0]!.n).toBe('0');
    });
  });

  describe('the command', () => {
    it('revises the subject and blocks of its own sent-back draft through the screen\'s writer: a new hash, a revision one up, still a draft, and nothing else changes', async () => {
      const g = await grantOf();
      const c = await seed({ grant: g, rejections: ['Sửa lại tiêu đề'] });
      const before = await state(c.id);
      const out = await runtime.execute<{ id: string; status: string; revision: number; aiDrafted: boolean }>('email.mcp.campaign_revise', { id: c.id, revision: c.revision, subject: 'Tiêu đề đã sửa', blocks: NEW_BLOCKS }, { actor: asGrantActor('owner', g), orgId: orgA });
      expect(out).toMatchObject({ id: c.id, status: 'draft', revision: c.revision + 1, aiDrafted: true });
      const after = await state(c.id);
      expect(after.revision).toBe(c.revision + 1);
      expect(after.status).toBe('draft');
      expect(after.content_hash).not.toBe(before.content_hash);
      expect(String(after.subject)).toContain('Tiêu đề đã sửa');
      expect(after.blocks).toEqual(NEW_BLOCKS);
      expect(after.updated_by).toBe(users.owner);
      expect(after.ai_grant_id).toBe(g);
      // The round is spent: a second revision is refused until a person sends it back again.
      const again = await refusal(runtime.execute('email.mcp.campaign_revise', { id: c.id, revision: c.revision + 1, subject: 'Lần hai', blocks: NEW_BLOCKS }, { actor: asGrantActor('owner', g), orgId: orgA }));
      expect(again.code).toBe('DRAFT_NOT_SENT_BACK');
    });

    it('refuses another grant\'s draft, an old AI draft, a person\'s draft, a draft not sent back, a stale revision and a revision that changes nothing', async () => {
      const other = await grantOf();
      const g = await grantOf();
      const run = (id: string, revision: number, subject = 'Mới', blocks: unknown = NEW_BLOCKS) => runtime.execute('email.mcp.campaign_revise', { id, revision, subject, blocks }, { actor: asGrantActor('owner', g), orgId: orgA });
      const theirs = await seed({ grant: other, rejections: ['x'] });
      expect((await refusal(run(theirs.id, theirs.revision))).code).toBe('DRAFT_NOT_REVISABLE');
      const old = await seed({ grant: null, rejections: ['x'] });
      expect((await refusal(run(old.id, old.revision))).code).toBe('DRAFT_NOT_REVISABLE');
      const person = await seed({ aiDrafted: false, grant: null, rejections: ['x'] });
      expect((await refusal(run(person.id, person.revision))).code).toBe('DRAFT_NOT_REVISABLE');
      const never = await seed({ grant: g });
      expect((await refusal(run(never.id, never.revision))).code).toBe('DRAFT_NOT_SENT_BACK');
      const mine = await seed({ grant: g, rejections: ['x'] });
      const stale = await refusal(run(mine.id, mine.revision - 1));
      expect(stale.code).toBe('STALE_REVISION');
      expect(stale.status).toBe(409);
      const { rows } = await sqlAdmin<{ subject: string; blocks: unknown }>(`SELECT subject, blocks FROM ludy_email.campaign WHERE org_id = $1 AND id = $2`, [orgA, mine.id]);
      const same = await refusal(run(mine.id, mine.revision, rows[0]!.subject, rows[0]!.blocks));
      expect(same.code).toBe('NOTHING_TO_REVISE');
      const missing = await refusal(run(randomUUID(), 1));
      expect(missing.code).toBe('CAMPAIGN_NOT_FOUND');
      // A draft of another org is not found by this grant's org context.
      const foreign = await seed({ org: orgB, grant: g, rejections: ['x'] });
      expect((await refusal(run(foreign.id, foreign.revision))).code).toBe('CAMPAIGN_NOT_FOUND');
    });

    it('is a command for a company grant\'s owner or admin only: a member-bound grant and a browser session are refused', async () => {
      const g = await grantOf();
      const c = await seed({ grant: g, rejections: ['x'] });
      const input = { id: c.id, revision: c.revision, subject: 'Mới', blocks: NEW_BLOCKS };
      // The database never lets a member-bound grant hold a write scope (agent_grant_scopes_ck), so this one holds the member scopes only and the command is refused by its own scope.
      const member = await insertGrant(orgA, 'member', ['ludy.read', 'ludy.member.read'], 'member');
      await refusal(runtime.execute('email.mcp.campaign_revise', input, { actor: asGrantActor('member', member, ['ludy.read', 'ludy.member.read'], 'member'), orgId: orgA }));
      await refusal(runtime.execute('email.mcp.campaign_revise', input, { actor: asUser('owner'), orgId: orgA }));
      expect((await state(c.id)).revision).toBe(c.revision);
    });
  });

  describe('the definer read of the latest decision', () => {
    const LATEST = 'SELECT * FROM ludy_kernel.mcp_email_latest_decisions()';

    it('answers only for the asking grant\'s own AI drafts that are still drafts, with the latest decision of each and nothing of who decided, the snapshot or the hash', async () => {
      const g = await grantOf();
      const other = await grantOf();
      const mine = await seed({ grant: g, rejections: ['Vòng một', 'Vòng hai'] });
      const never = await seed({ grant: g });
      await seed({ grant: other, rejections: ['của kết nối khác'] });
      await seed({ grant: null, rejections: ['bản cũ không có kết nối'] });
      await seed({ aiDrafted: false, grant: g, rejections: ['của người'] });
      await seed({ grant: g, by: 'admin', rejections: ['của người duyệt khác'] });
      await seed({ grant: g, rejections: ['đã gửi lại'], status: 'in_review' });
      await seed({ org: orgB, grant: g, rejections: ['org khác'] });
      const rows = await inWrite(g, (_attempt, read) => read(LATEST));
      expect(rows.map((r) => r.campaign_id)).toEqual([mine.id]);
      expect(rows.some((r) => r.campaign_id === never.id)).toBe(false);
      const row = rows[0]!;
      expect(Object.keys(row).sort()).toEqual(['campaign_id', 'decided_at', 'decision', 'reason', 'revision']);
      // The latest decision only: the second round's reason on the revision before the current one.
      expect(row.decision).toBe('rejected');
      expect(row.reason).toBe('Vòng hai');
      expect(row.revision).toBe(mine.revision - 1);
      expect(JSON.stringify(rows)).not.toContain(SNAPSHOT_CANARY);
      expect(JSON.stringify(rows)).not.toContain(users.admin!);
      expect(JSON.stringify(rows)).not.toContain(HASH);
    });

    it('answers nothing for another grant of the same person, and the approvals table itself stays closed to the agent context', async () => {
      const g = await grantOf();
      const other = await grantOf();
      await seed({ grant: g, rejections: ['x'] });
      expect(await inWrite(other, (_attempt, read) => read(LATEST))).toEqual([]);
      expect(await inWrite(g, (_attempt, read) => read('SELECT id FROM ludy_email.campaign_approval'))).toEqual([]);
    });

    it('answers nothing to a person\'s session or a system context, even when the asked org has a sent-back draft of the grantor', async () => {
      const g = await grantOf();
      await seed({ grant: g, rejections: ['x'] });
      for (const [role, enter] of [
        ['ludy_app', (c: pg.Client) => c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [orgA, contextToken(users.owner!, orgA)])],
        ['ludy_worker', (c: pg.Client) => c.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [orgA])],
      ] as const) {
        const url = new URL(adminUrl);
        url.username = dbIds!.roleName(role);
        url.password = role === 'ludy_app' ? 'test-app-pw' : 'test-worker-pw';
        const c = createDbClient({ connectionString: url.toString() }, dbIds);
        await c.connect();
        try {
          await c.query('BEGIN');
          await enter(c);
          expect((await c.query(LATEST)).rows, role).toEqual([]);
        } finally {
          await c.query('ROLLBACK').catch(() => {});
          await c.end();
        }
      }
    });

    it('answers nothing outside an agent context, and is executable by the tenant role only', async () => {
      const g = await grantOf();
      await seed({ grant: g, rejections: ['x'] });
      expect((await sqlAdmin(LATEST)).rows).toEqual([]);
      const fn = 'ludy_kernel.mcp_email_latest_decisions()';
      const { rows } = await sqlAdmin<{ tenant: boolean; others: boolean[]; public_exec: boolean }>(
        `SELECT has_function_privilege($1, '${fn}', 'EXECUTE') AS tenant,
                ARRAY(SELECT has_function_privilege(r, '${fn}', 'EXECUTE') FROM unnest($2::text[]) r) AS others,
                EXISTS (SELECT 1 FROM pg_proc p, aclexplode(p.proacl) a WHERE p.oid = '${fn}'::regprocedure AND a.grantee = 0) AS public_exec`,
        [dbIds!.roleName('ludy_tenant'), ['ludy_prober', 'ludy_reporter', 'ludy_auth_reader'].map((r) => dbIds!.roleName(r))],
      );
      expect(rows[0]).toEqual({ tenant: true, others: [false, false, false], public_exec: false });
    });
  });

  describe('the read', () => {
    const read = (grantId: string, input: unknown = {}, actor?: UserActor) => runtime.query<{ drafts: Row[]; total: number; truncated: boolean }>('email.mcp.change_requests', input, { actor: actor ?? asGrantActor('owner', grantId), orgId: orgA });

    it('lists exactly the asking grant\'s own sent-back drafts, newest first, with the latest round\'s note as one plain line and no decider, snapshot or hash', async () => {
      const g = await grantOf();
      const other = await grantOf();
      const mine1 = await seed({ grant: g, rejections: ['Vòng một', 'Sửa\nđoạn​ mở đầu‮ và giá'], decidedBy: 'admin' });
      const mine2 = await seed({ grant: g, rejections: ['Thêm nút đăng ký'] });
      await seed({ grant: other, rejections: ['của kết nối khác'] });
      await seed({ grant: null, rejections: ['bản cũ không có kết nối'] });
      await seed({ aiDrafted: false, grant: g, rejections: ['của người'] });
      await seed({ grant: g, by: 'admin', rejections: ['của người duyệt khác'] });
      await seed({ grant: g });
      await seed({ grant: g, rejections: ['đã gửi lại'], status: 'in_review' });
      await seed({ grant: g, rejections: ['đã bị sửa tiếp'], editedSince: true });
      await seed({ org: orgB, grant: g, rejections: ['org khác'] });
      const out = await read(g);
      expect(out.drafts.map((d) => d.id).sort()).toEqual([mine1.id, mine2.id].sort());
      expect(Object.keys(out).sort()).toEqual(['drafts', 'total', 'truncated']);
      expect(out.total).toBe(2);
      expect(out.truncated).toBe(false);
      for (const d of out.drafts) expect(Object.keys(d).sort()).toEqual(READ_KEYS);
      const first = out.drafts.find((d) => d.id === mine1.id)!;
      expect(first.revision).toBe(mine1.revision);
      // The latest round's reason as one plain line: no newline, no zero-width or bidi character, and never the older round's.
      expect(first.note).toBe('Sửa đoạn mở đầu và giá');
      expect(first.noteTruncated).toBe(false);
      expect(JSON.stringify(out)).not.toContain('Vòng một');
      expect(JSON.stringify(out)).not.toContain(SNAPSHOT_CANARY);
      expect(JSON.stringify(out)).not.toContain(users.admin!);
      expect(JSON.stringify(out)).not.toContain(HASH);
      expect(Object.keys(first)).not.toContain('contentHash');
      expect(String(out.drafts[0]!.sentBackAt) >= String(out.drafts[1]!.sentBackAt)).toBe(true);
    });

    it('returns the blocks without hidden, bidirectional or control characters, keeping the line breaks', async () => {
      const g = await grantOf();
      const c = await seed({ grant: g, rejections: ['x'] });
      await sqlAdmin(`UPDATE ludy_email.campaign SET blocks = $3::jsonb WHERE org_id = $1 AND id = $2`, [orgA, c.id, JSON.stringify([{ type: 'text', text: 'Dòng một\u200b\u202e ẩn\nDòng hai' }])]);
      const out = await read(g);
      expect(out.drafts.find((d) => d.id === c.id)!.blocks).toEqual([{ type: 'text', text: 'Dòng một ẩn\nDòng hai' }]);
    });

    it('says null when the reviewer wrote nothing, and lists nothing once the draft is revised', async () => {
      const g = await grantOf();
      const c = await seed({ grant: g, rejections: [''] });
      expect((await read(g)).drafts[0]!.note).toBeNull();
      await runtime.execute('email.mcp.campaign_revise', { id: c.id, revision: c.revision, subject: 'Đã sửa', blocks: NEW_BLOCKS }, { actor: asGrantActor('owner', g), orgId: orgA });
      expect((await read(g)).drafts).toEqual([]);
    });

    it('is refused for a grant without the Engage write scope, a member-bound grant, a browser session and an argument outside the schema', async () => {
      const readOnly = await insertGrant(orgA, 'owner', ['ludy.read']);
      expect((await refusal(read(readOnly, {}, asGrantActor('owner', readOnly, ['ludy.read'])))).status).toBe(403);
      const draftOnly = await insertGrant(orgA, 'owner', ['ludy.read', 'ludy.social.draft']);
      expect((await refusal(read(draftOnly, {}, asGrantActor('owner', draftOnly, ['ludy.read', 'ludy.social.draft'])))).status).toBe(403);
      const member = await insertGrant(orgA, 'member', ['ludy.read', 'ludy.member.read'], 'member');
      expect((await refusal(read(member, {}, asGrantActor('member', member, ['ludy.read', 'ludy.member.read'], 'member')))).status).toBe(403);
      expect((await refusal(runtime.query('email.mcp.change_requests', {}, { actor: asUser('owner'), orgId: orgA }))).status).toBe(403);
      const g = await grantOf();
      await expect(read(g, { limit: 26 })).rejects.toBeInstanceOf(DomainError);
      await expect(read(g, { campaignId: randomUUID() })).rejects.toBeInstanceOf(DomainError);
    });
  });
});
