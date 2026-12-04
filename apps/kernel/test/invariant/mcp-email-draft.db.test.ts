// SPDX-License-Identifier: AGPL-3.0-only
// The database's bounds on the Email campaign draft of a connected marketing coworker (#6441, epic #3857, ADR-0051): what `ludy_kernel.mcp_write_row_ok` lets the sealed engage write context do to
// `ludy_email.campaign`. Insert only, as a new draft at revision 1 marked `ai_drafted`, created by the grantor with no editor, and with nothing scheduled, started, sent, paused, cancelled,
// snapshotted or counted; never an update or a delete of a campaign; never another Email table; and never by the ads kind. Self-contained: it migrates its own database and asks the helper itself, with
// no command or runtime. Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '@ludy/db/migrate';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('the sealed engage write context and an Email campaign (#6441)', () => {
  const dbName = `ludy_test_mcp_email_draft_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let client: pg.Client | undefined;
  const grantor = randomUUID();
  const other = randomUUID();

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
    client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
  });

  afterAll(async () => {
    await client?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  const ok = async (kind: string, table: string, op: string, oldRow: object | null, newRow: object | null): Promise<boolean> => {
    const { rows } = await (client as pg.Client).query<{ ok: boolean }>(`SELECT ludy_kernel.mcp_write_row_ok($1, $2, $3, $4::jsonb, $5::jsonb, $6::uuid) AS ok`, [
      kind,
      table,
      op,
      oldRow && JSON.stringify(oldRow),
      newRow && JSON.stringify(newRow),
      grantor,
    ]);
    return rows[0]?.ok === true;
  };
  const fresh = (): Record<string, unknown> => ({
    status: 'draft',
    ai_drafted: true,
    revision: 1,
    created_by: grantor,
    updated_by: null,
    scheduled_at: null,
    started_at: null,
    sent_at: null,
    paused_at: null,
    pause_reason: null,
    cancelled_at: null,
    recipient_snapshot_done: false,
    total_recipients: 0,
    queued_count: 0,
    skipped_count: 0,
  });

  it('names only columns the campaign table has: its IS NULL checks would pass on a column that was renamed (#6451 review)', async () => {
    // `p_new ->> 'x' IS NULL` is true for a key the row no longer has, so a renamed column would silently drop its check. This pins the list the branch tests, against the real table.
    const { rows } = await (client as pg.Client).query<{ column_name: string }>(`SELECT column_name FROM information_schema.columns WHERE table_schema = 'ludy_email' AND table_name = 'campaign'`);
    const have = new Set(rows.map((r) => r.column_name));
    const named = Object.keys(fresh());
    expect(named.filter((c) => !have.has(c)), 'columns the mcp_write_row_ok Email branch names that the table lacks').toEqual([]);
    expect(named).toHaveLength(15);
    // And the fixture is the function's own list: the columns the Email campaign branch of the function names, read from its definition, are exactly these.
    const def = (await (client as pg.Client).query<{ def: string }>(`SELECT pg_catalog.pg_get_functiondef('ludy_kernel.mcp_write_row_ok(text,text,text,jsonb,jsonb,uuid)'::regprocedure) AS def`)).rows[0]?.def ?? '';
    const start = def.indexOf("WHEN p_table = 'ludy_email.campaign'");
    expect(start, 'the Email campaign branch is in the function').toBeGreaterThan(-1);
    // The branch ends at the next WHEN of the CASE or at its ELSE, whichever comes first (so it also holds when the campaign branch is last or the CASE is reordered).
    const ends = ['WHEN p_table', 'ELSE false'].map((word) => def.indexOf(word, start + 10)).filter((i) => i > start);
    expect(ends.length, 'the Email campaign branch is followed by another WHEN or the ELSE').toBeGreaterThan(0);
    const branch = def.slice(start, Math.min(...ends));
    const inBranch = new Set([...branch.matchAll(/p_new ->> '([a-z_]+)'/g)].map((m) => m[1] as string));
    expect([...inBranch].sort()).toEqual([...named].sort());
  });

  it('lets the engage context insert exactly the shape of a new AI draft', async () => {
    expect(await ok('mcp_engage_write', 'ludy_email.campaign', 'INSERT', null, fresh())).toBe(true);
  });

  it('refuses every insert that is not that shape', async () => {
    const bads: Array<[string, Record<string, unknown>]> = [
      ['status approved', { ...fresh(), status: 'approved' }],
      ['status in_review', { ...fresh(), status: 'in_review' }],
      ['not AI drafted', { ...fresh(), ai_drafted: false }],
      ['revision 2', { ...fresh(), revision: 2 }],
      ['another creator', { ...fresh(), created_by: other }],
      ['an editor already', { ...fresh(), updated_by: grantor }],
      ['scheduled', { ...fresh(), scheduled_at: '2030-01-01T00:00:00Z' }],
      ['started', { ...fresh(), started_at: '2030-01-01T00:00:00Z' }],
      ['sent', { ...fresh(), sent_at: '2030-01-01T00:00:00Z' }],
      ['paused', { ...fresh(), paused_at: '2030-01-01T00:00:00Z' }],
      ['pause reason', { ...fresh(), pause_reason: 'manual' }],
      ['cancelled', { ...fresh(), cancelled_at: '2030-01-01T00:00:00Z' }],
      ['snapshot done', { ...fresh(), recipient_snapshot_done: true }],
      ['recipients counted', { ...fresh(), total_recipients: 5 }],
      ['queued counted', { ...fresh(), queued_count: 1 }],
      ['skipped counted', { ...fresh(), skipped_count: 1 }],
    ];
    for (const [label, row] of bads) expect(await ok('mcp_engage_write', 'ludy_email.campaign', 'INSERT', null, row), label).toBe(false);
  });

  it('never lets it change or remove a campaign, a person\'s or its own', async () => {
    expect(await ok('mcp_engage_write', 'ludy_email.campaign', 'UPDATE', fresh(), { ...fresh(), status: 'in_review' })).toBe(false);
    expect(await ok('mcp_engage_write', 'ludy_email.campaign', 'UPDATE', fresh(), { ...fresh(), subject: 'edited' })).toBe(false);
    expect(await ok('mcp_engage_write', 'ludy_email.campaign', 'UPDATE', { ...fresh(), ai_drafted: false }, { ...fresh(), status: 'scheduled' })).toBe(false);
    expect(await ok('mcp_engage_write', 'ludy_email.campaign', 'DELETE', fresh(), null)).toBe(false);
  });

  it('allows no other Email table, and not the ads kind a campaign', async () => {
    const tables = ['campaign_approval', 'campaign_recipient', 'campaign_link', 'template', 'template_version', 'marketing_setting', 'audience', 'audience_member', 'topic', 'sender_domain', 'consent_event'];
    for (const t of tables) for (const op of ['INSERT', 'UPDATE', 'DELETE']) expect(await ok('mcp_engage_write', `ludy_email.${t}`, op, op === 'INSERT' ? null : fresh(), op === 'DELETE' ? null : fresh()), `${t} ${op}`).toBe(false);
    expect(await ok('mcp_ads_draft', 'ludy_email.campaign', 'INSERT', null, fresh())).toBe(false);
    expect(await ok('mcp_company_draft', 'ludy_email.campaign', 'INSERT', null, fresh())).toBe(false);
  });
});
