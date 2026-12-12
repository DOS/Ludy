// SPDX-License-Identifier: AGPL-3.0-only
// What a member-bound MCP grant may read of a member's own private work, pinned before the first private tool exists (#7647 step 0; owner decision 2026-12-09; ADR-0049, ADR-0051 decision 2).
// The private tools (`ludy_my_tasks`, `ludy_my_meetings`, `ludy_my_notes`) land in step 1 as rows of `ludy_kernel.mcp_member_table` and the read policies that go with them. Every case here holds now
// (the catalog is empty, so a member context reads nothing private) and keeps holding when those rows land, so step 1 changes no test of the suite:
// - a note or a meeting another member holds in private is never read by a member context, in any table of the catalog or out of it, and a member context never reads a row its own person does not;
// - a table the catalog does not list is closed to a member context (the private notes and meetings are today);
// - the catalog may list only the exact tables step 1 adds (CATALOG_ALLOWED below; a later PR that wants another table changes this file, which the suite runs from base, and so needs the PO's
//   review), and the notes metadata table holds exactly the listed columns, so no text of a note can be added to it by a name that escapes a denylist;
// - every listed table is exercised: each member reads at least one row of their own in it, so the cases cannot pass over an empty table;
// - a company grant never reads a member's private items;
// - a catalog row names an org TABLE with row security and a policy of its own (never a view: a view has no policy, and one that read the sealed member would fail the Vy background net), and never a
//   relation that holds a note body or a transcript: a note's text reaches no tool, only the member's confirmation puts it anywhere (the V9 rule). Notes therefore enter the catalog as a metadata
//   table of their own (title, notebook, dates, tags; no body), kept by a trigger on `ludy_notes.note` (PO decision on #7656), never as `ludy_notes.note`;
// - another org's rows, and a sealed member who is not a member of the org, read nothing.
// The tables are found in the catalog at run time, never listed here, so a row added in step 1 is held to every case without a change to this file.
// The sealed contexts are written by the superuser (ctx_write) in the exact shape the entries write, then read as ludy_tenant; no entry or tool of the feature is needed.
// Part of the invariant suite: its fixtures are its own, and it imports package code under test, never helpers from outside test/invariant/.
// Set LUDY_TEST_ADMIN_URL to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime, type UserActor } from '@ludy/kernel-runtime';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';
import { notesCommands, notesQueries } from '@ludy/mod-notes';
import { meetingsCommands, meetingsQueries } from '@ludy/mod-meetings';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

// The private tables that exist today: a member context reads none of them unless the catalog lists it.
const PRIVATE_TABLES = ['ludy_notes.note', 'ludy_meetings.meeting'];
// A word in each member's private rows: it names the owner, so a leak names whose row was read.
const tag = (who: string) => `[7647:${who}]`;
// The tables step 1 puts in the member catalog, and no others (decision of #7647, owner rules of 2026-12-09): a member's own tasks (the seat they hold; their reports' tasks are not theirs), the metadata of
// their own notes (never the text), and their own meetings with the published minutes and action items. Another table needs a change to this list and the PO's review.
const CATALOG_ALLOWED = ['ludy_kernel.task', 'ludy_meetings.action_item', 'ludy_meetings.meeting', 'ludy_meetings.meeting_result', 'ludy_notes.note_meta'];
// The notes metadata table holds these columns and no other: no body, no excerpt, no preview.
const NOTE_META_COLUMNS = ['archived_at', 'author_user_id', 'created_at', 'id', 'notebook_id', 'org_id', 'pinned', 'tags', 'title', 'updated_at'];
// Rows that are a member's own though another member's tag is on them: the meeting someone recorded and named them an attendee of.
// A word in the unpublished result and action item of a meeting (see seedMeeting).
const DRAFT_WORD = 'DRAFT7647';
const withMark = (who: string) => `with:${who}`;
const privateWord = (table: string) => (table === 'ludy_notes.note' ? 'private note' : 'attendees meeting');

suite("what a member-bound MCP grant reads of a member's own private work (#7647 step 0, invariants first)", () => {
  const dbName = `ludy_test_mcp_member_private_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  const pools: pg.Pool[] = [];
  let runtime: Runtime;
  let orgA = '';
  let orgB = '';
  const users: Record<string, string> = {};
  const asUser = (who: string): UserActor => ({ type: 'user', userId: users[who] as string, aal: 'aal1' });
  const roleOf = (who: string) => (who === 'carol' ? 'viewer' : who === 'owner' ? 'owner' : 'member');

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

  // The context the member entry seals and the one a person's own session has, written by the superuser, then the session reads as ludy_tenant.
  type Sealed = Record<string, unknown>;
  // A member grant (or a company one) as the consent makes it, one per person, so the sealed context carries a real grant id as the entry writes it.
  const grants: Record<string, string> = {};
  let grantCount = 0;
  async function makeGrant(org: string, who: string, kind: 'member' | 'company') {
    const id = randomUUID();
    grantCount += 1;
    await sqlAdmin(
      `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
       VALUES ($1, $2, $3, $4, 'Test client', 'client.example.com', ARRAY['ludy.read'], $5, clock_timestamp(), now() + interval '30 days', $3, $6, ${kind === 'member' ? '$3' : 'NULL'})`,
      [org, id, users[who], `client-${grantCount}-${id}`, `oauth-${id}`, kind],
    );
    return id;
  }
  const memberCtx = (org: string, who: string, role = 'member'): Sealed => ({
    v: 1, org, actor: 'agent', user: null, role, agent: grants[who] ?? randomUUID(), run: null, position: null, module: 'kernel', max_risk: 'R0', tainted: true, le_scope: ['*'], flags: [], kind: 'mcp_member', member: users[who] ?? who,
  });
  const companyCtx = (org: string, grantor: string): Sealed => ({
    v: 1, org, actor: 'agent', user: null, role: 'admin', agent: grants.companyOwner ?? randomUUID(), run: null, position: null, module: 'kernel', max_risk: 'R0', tainted: true, le_scope: ['*'], flags: [], kind: 'mcp_company', grantor,
  });
  const personCtx = (org: string, who: string, role = 'member'): Sealed => ({ v: 1, org, actor: 'user', user: who, role, le_scope: ['*'], flags: [] });
  async function asSealed<T>(ctx: Sealed, fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      await c.query('BEGIN');
      await c.query('SELECT ludy_kernel.ctx_write($1::jsonb)', [JSON.stringify(ctx)]);
      await c.query('SET LOCAL ROLE ludy_tenant');
      return await fn(c);
    } finally {
      await c.query('ROLLBACK').catch(() => undefined);
      await c.end();
    }
  }
  // Every row of one table the context reads, as the JSON text of the row. A table the login cannot read answers nothing.
  async function rowsOf(ctx: Sealed, table: string): Promise<string[]> {
    return asSealed(ctx, async (c) => {
      try {
        return (await c.query<{ j: string }>(`SELECT pg_catalog.row_to_json(t)::text AS j FROM ${table} t`)).rows.map((r) => r.j);
      } catch (error) {
        if ((error as { code?: string }).code === '42501') return [];
        throw error;
      }
    });
  }
  const catalog = async () => (await sqlAdmin<{ table_name: string }>(`SELECT table_name FROM ludy_kernel.mcp_member_table ORDER BY 1`)).rows.map((r) => r.table_name);

  const execAs = (who: string, name: string, input: unknown, org = orgA) => runtime.execute(name, input, { actor: asUser(who), orgId: org });
  // Notes go through the notes command, so the metadata table (kept by a trigger on the note, #7656) is filled the way it is in use.
  async function seedNote(org: string, owner: string, visibility: 'private' | 'org') {
    await execAs(owner, 'notes.note.create', { title: `${tag(owner)} ${visibility} note`, body: `${tag(owner)} text of a ${visibility} note`, visibility, tags: [] }, org);
  }
  // A meeting as the commands make it: a summary, an action item, published; an attendee when one is named (their own row too).
  async function seedMeeting(org: string, recorder: string, visibility: 'org' | 'attendees', attendee?: string, publish = true) {
    const meetingId = randomUUID();
    const kind = attendee ? 'shared' : visibility === 'org' ? 'org' : 'attendees';
    const mark = attendee ? ` ${withMark(attendee)}` : '';
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting (org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id, visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date)
       VALUES ($1, $2, $5, 'vi', now(), now() + interval '30 minutes', 1800, $3, $4, 'ready', 'told_at_start', $3, now(), '1.0', current_date + 30, current_date + 365)`,
      [org, meetingId, users[recorder], visibility, `${tag(recorder)} ${kind} meeting${mark}`],
    );
    if (attendee) await sqlAdmin('INSERT INTO ludy_meetings.meeting_reader (org_id, id, meeting_id, user_id) VALUES ($1, $2, $3, $4)', [org, randomUUID(), meetingId, users[attendee]]);
    // An unpublished result and item carry the word DRAFT: the model's draft is tainted, and only published minutes may reach an agent, so no member grant may read them.
    const stage = publish ? '' : `${DRAFT_WORD} `;
    await execAs(recorder, 'meetings.summary.save', { meetingId, summary: `${tag(recorder)} ${stage}summary${mark}`, decisions: [`${tag(recorder)} ${stage}decision${mark}`] }, org);
    await execAs(recorder, 'meetings.action_item.create', { meetingId, title: `${tag(recorder)} ${stage}item${mark}`, who: 'An', whoUserId: null, when: 'thứ sáu', whenDate: null, transcriptSeconds: 5 }, org);
    if (publish) await execAs(recorder, 'meetings.result.publish', { meetingId, confirmed: true }, org);
  }
  // The seat a member holds, and a task assigned to it. Bob's seat reports to Alice's: a supervisor does not own the tasks of the seat under them.
  async function seedSeat(org: string, who: string, reportsTo: string | null): Promise<string> {
    const id = randomUUID();
    await sqlAdmin(`INSERT INTO ludy_kernel.position (org_id, id, title, module, role_key, reports_to, holder_user_id) VALUES ($1, $2, $3, 'kernel', 'member', $4, $5)`, [org, id, `${tag(who)} seat`, reportsTo, users[who]]);
    return id;
  }
  async function seedTask(org: string, owner: string, seat: string) {
    await sqlAdmin(`INSERT INTO ludy_kernel.task (org_id, id, title, source, created_by_type, created_by_id, assignee_position_id) VALUES ($1, $2, $3, 'human', 'user', $4, $5)`, [
      org, randomUUID(), `${tag(owner)} task`, users[owner], seat,
    ]);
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
    runtime = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...notesCommands, ...meetingsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...notesQueries, ...meetingsQueries],
    });
    for (const key of ['owner', 'alice', 'bob', 'carol', 'foreign']) users[key] = await upsertIdentity(db, { issuer: 'mcp-member-private', subject: key, email: `${key}@mcp-member-private.test`, name: key });
    orgA = (await createOrg(runtime, asUser('owner'), 'Org A')).orgId;
    orgB = (await createOrg(runtime, asUser('foreign'), 'Org B')).orgId;
    await sqlAdmin(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'viewer')`, [orgA, users.alice, users.bob, users.carol]);
    for (const who of ['alice', 'bob', 'carol']) grants[who] = await makeGrant(orgA, who, 'member');
    grants.owner = await makeGrant(orgA, 'owner', 'member');
    grants.companyOwner = await makeGrant(orgA, 'owner', 'company');
    // Each of Alice, Bob and the owner holds a private note and an org note, a meeting of attendees only and an org meeting; Alice also holds one Bob attends, and Alice and Bob each hold a seat
    // with a task (Bob's seat under Alice's). The owner's own grant, and a company grant, must not read the members' private ones either.
    for (const who of ['alice', 'bob', 'owner']) {
      await seedNote(orgA, who, 'private');
      await seedNote(orgA, who, 'org');
      await seedMeeting(orgA, who, 'attendees');
      await seedMeeting(orgA, who, 'org');
    }
    await seedMeeting(orgA, 'alice', 'attendees', 'bob');
    // A meeting of Alice's whose result and action item are still drafts, Bob an attendee: neither grant may read them, in any table.
    await seedMeeting(orgA, 'alice', 'attendees', 'bob', false);
    const aliceSeat = await seedSeat(orgA, 'alice', null);
    const bobSeat = await seedSeat(orgA, 'bob', aliceSeat);
    await seedTask(orgA, 'alice', aliceSeat);
    await seedTask(orgA, 'bob', bobSeat);
    // Another org holds the same kinds of rows, which no member of org A may read.
    await seedNote(orgB, 'foreign', 'private');
    await seedNote(orgB, 'foreign', 'org');
    await seedMeeting(orgB, 'foreign', 'attendees');
    await seedMeeting(orgB, 'foreign', 'org');
    const foreignSeat = await seedSeat(orgB, 'foreign', null);
    await seedTask(orgB, 'foreign', foreignSeat);
  }, 300_000);

  afterAll(async () => {
    for (const pool of pools) await pool.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  // A row is the member's own when it carries their tag, or names them as an attendee; a row with another member's tag and no such mark is not.
  const isOthers = (row: string, who: string) => ['alice', 'bob', 'owner', 'foreign'].some((o) => o !== who && row.includes(tag(o))) && !row.includes(withMark(who));

  it("has private rows in the tables to guard, and a person reads their own private rows and not another member's (the fixtures are not vacuous)", async () => {
    for (const table of PRIVATE_TABLES) {
      for (const who of ['alice', 'bob']) {
        const other = who === 'alice' ? 'bob' : 'alice';
        const rows = (await rowsOf(personCtx(orgA, users[who] as string), table)).join('\n');
        expect(rows, `${who} reads their own private row of ${table}`).toContain(`${tag(who)} ${privateWord(table)}`);
        expect(rows, `${who} reads no private row of ${other} in ${table}`).not.toContain(`${tag(other)} ${privateWord(table)}`);
      }
    }
    // The derived tables have rows to guard too: the tasks of the two seats, and the minutes and action items of the published meetings.
    for (const table of ['ludy_kernel.task', 'ludy_meetings.meeting_result', 'ludy_meetings.action_item']) {
      const rows = (await rowsOf(personCtx(orgA, users.alice as string), table)).join('\n');
      expect(rows, `alice reads her own row of ${table}`).toContain(tag('alice'));
    }
    // The drafts exist and their recorder reads them as a person, so the cases below that find none in a member context mean something.
    for (const table of ['ludy_meetings.meeting_result', 'ludy_meetings.action_item']) {
      expect((await rowsOf(personCtx(orgA, users.alice as string), table)).join('\n'), `alice reads her own draft in ${table}`).toContain(DRAFT_WORD);
    }
  });

  it("closes the private notes and meetings to a member context unless the catalog lists their table, and never reads another member's row from a listed one", async () => {
    const listed = await catalog();
    for (const table of PRIVATE_TABLES) {
      for (const who of ['alice', 'bob', 'carol', 'owner']) {
        const rows = await rowsOf(memberCtx(orgA, who, roleOf(who)), table);
        if (!listed.includes(table)) {
          expect(rows, `${who} reads a row of ${table}, which the catalog does not list`).toEqual([]);
          continue;
        }
        for (const row of rows) {
          expect(isOthers(row, who), `${who}'s grant reads a row of another member in ${table}: ${row.slice(0, 120)}`).toBe(false);
          expect(row, `${who}'s grant reads an unpublished result or item in ${table}`).not.toContain(DRAFT_WORD);
        }
      }
    }
  });

  it("reads, in every table the catalog lists, no row its own person does not read, no row of another org, no row of another member (private or shared: only their own), and at least one row of their own", async () => {
    for (const table of await catalog()) {
      for (const who of ['alice', 'bob', 'carol', 'owner']) {
        const own = new Set(await rowsOf(personCtx(orgA, users[who] as string, roleOf(who)), table));
        const rows = await rowsOf(memberCtx(orgA, who, roleOf(who)), table);
        for (const row of rows) {
          expect(own.has(row), `${who}'s grant reads a row of ${table} that ${who} does not: ${row.slice(0, 120)}`).toBe(true);
          expect(isOthers(row, who), `${who}'s grant reads a row of another member in ${table}: ${row.slice(0, 120)}`).toBe(false);
          expect(row, `${who}'s grant reads a row of another org in ${table}`).not.toContain(tag('foreign'));
          expect(row, `${who}'s grant reads an unpublished result or item in ${table}: only published minutes may reach an agent`).not.toContain(DRAFT_WORD);
        }
        // The red team must not pass over an empty table: Alice and Bob each hold rows in every table, so each grant reads one.
        if (who === 'alice' || who === 'bob') expect(rows.some((r) => r.includes(tag(who))), `${who}'s grant reads no row of its own in ${table}`).toBe(true);
      }
    }
  });

  it("never lets a company grant read a member's private items, in the private tables or in any listed one", async () => {
    for (const table of new Set([...PRIVATE_TABLES, ...(await catalog())])) {
      const text = (await rowsOf(companyCtx(orgA, users.owner as string), table)).join('\n');
      for (const who of ['alice', 'bob', 'owner']) {
        expect(text, `a company grant reads ${who}'s private note in ${table}`).not.toContain(`${tag(who)} private note`);
        expect(text, `a company grant reads ${who}'s attendees-only meeting in ${table}`).not.toContain(`${tag(who)} attendees meeting`);
        expect(text, `a company grant reads ${who}'s shared meeting in ${table}`).not.toContain(`${tag(who)} shared meeting`);
      }
    }
  });

  it('reads nothing for a sealed member who is not a member of the org, in the private tables and in every listed one', async () => {
    const stranger = randomUUID();
    const listed = await catalog();
    for (const table of new Set([...PRIVATE_TABLES, ...listed])) {
      const own = new Set(await rowsOf(personCtx(orgA, stranger), table));
      const rows = await rowsOf(memberCtx(orgA, stranger), table);
      for (const row of rows) expect(own.has(row), `a stranger's grant reads a row of ${table}: ${row.slice(0, 120)}`).toBe(true);
      if (!listed.includes(table)) expect(rows, table).toEqual([]);
    }
  });

  it('lists only the tables step 1 adds, each an org table with row security (never a view), and the notes metadata table with exactly its listed columns', async () => {
    for (const table of await catalog()) {
      expect(CATALOG_ALLOWED, `${table} is not a table the member catalog may list (a new one is a change to this list and the PO's review)`).toContain(table);
      const [schema, name] = table.split('.') as [string, string];
      const rel = (
        await sqlAdmin<{ kind: string; rls: boolean; cols: string[] }>(
          `SELECT c.relkind::text AS kind, c.relrowsecurity AS rls,
                  ARRAY(SELECT a.attname::text FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped ORDER BY 1) AS cols
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname = $2`,
          [schema, name],
        )
      ).rows[0];
      expect(rel, `${table} exists`).toBeDefined();
      expect(rel?.cols, `${table} is an org table`).toContain('org_id');
      expect(['r', 'p'], `${table} is a table (a view has no policy of its own)`).toContain(rel?.kind);
      expect(rel?.rls, `${table} has row security`).toBe(true);
      if (table === 'ludy_notes.note_meta') {
        expect(rel?.cols, 'the notes metadata table holds these columns and no other').toEqual(NOTE_META_COLUMNS);
        // The types as well as the names: a text column that could hold a note's body is a title with a cap, tags an array of text (not jsonb), the rest ids, flags and times.
        const types = (
          await sqlAdmin<{ column_name: string; data_type: string; udt_name: string }>(
            `SELECT column_name::text, data_type::text, udt_name::text FROM information_schema.columns WHERE table_schema = 'ludy_notes' AND table_name = 'note_meta'`,
          )
        ).rows;
        const typeOf = (c: string) => types.find((t) => t.column_name === c);
        for (const c of ['org_id', 'id', 'author_user_id', 'notebook_id']) expect(typeOf(c)?.udt_name, `note_meta.${c} is a uuid`).toBe('uuid');
        for (const c of ['created_at', 'updated_at', 'archived_at']) expect(typeOf(c)?.data_type, `note_meta.${c} is a timestamptz`).toBe('timestamp with time zone');
        expect(typeOf('pinned')?.data_type, 'note_meta.pinned is a boolean').toBe('boolean');
        expect(typeOf('title')?.data_type, 'note_meta.title is text').toBe('text');
        expect(typeOf('tags')?.udt_name, 'note_meta.tags is an array of text, not jsonb').toBe('_text');
        const checks = (await sqlAdmin<{ d: string }>(`SELECT pg_get_constraintdef(c.oid) AS d FROM pg_constraint c WHERE c.conrelid = 'ludy_notes.note_meta'::regclass AND c.contype = 'c'`)).rows.map((r) => r.d);
        const cap = checks.find((d) => /length\(/.test(d) && /title/.test(d));
        expect(cap, 'note_meta.title has a length cap (a CHECK on length(title))').toBeDefined();
        expect(Math.max(...((cap ?? '').match(/\d+/g) ?? ['999']).map(Number)), 'the cap on note_meta.title is at most 200 characters, as a note title is').toBeLessThanOrEqual(200);
      }
      expect(rel?.cols, `${table} holds a note body`).not.toContain('body');
    }
    // The table of the notes themselves, which holds the text, is never listed.
    expect(await catalog()).not.toContain('ludy_notes.note');
  });
});
