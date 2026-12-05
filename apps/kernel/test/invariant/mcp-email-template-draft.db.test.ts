// SPDX-License-Identifier: AGPL-3.0-only
// The database's bounds on the Email template draft of a connected marketing coworker (#6441, epic #3857, ADR-0051): what `ludy_kernel.mcp_write_row_ok` lets the sealed engage write context do to
// `ludy_email.template`. Insert only, a marketing (campaign) template with no slot, unpublished and unarchived, marked `ai_drafted`, created by the grantor; never an update (so never a publish or an
// archive), never a delete, never a transactional template (which would override a system mail), never a version row, and never by the ads kind. And the table's own guard: the AI mark never changes once the
// row is made. Self-contained: it migrates its own database and asks the helper itself, with no command or runtime. Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '@ludy/db/migrate';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('the sealed engage write context and an Email template (#6441)', () => {
  const dbName = `ludy_test_mcp_email_template_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
  const fresh = (): Record<string, unknown> => ({ kind: 'campaign', slot: null, ai_drafted: true, created_by: grantor, published_version: null, archived_at: null });
  const TABLE = 'ludy_email.template';

  it('lets the engage context insert exactly the shape of a new AI marketing template', async () => {
    expect(await ok('mcp_engage_write', TABLE, 'INSERT', null, fresh())).toBe(true);
  });

  it('refuses every insert that is not that shape', async () => {
    const bads: Array<[string, Record<string, unknown>]> = [
      ['a transactional template', { ...fresh(), kind: 'transactional', slot: 'kernel.member.invite' }],
      ['a transactional kind with no slot', { ...fresh(), kind: 'transactional' }],
      ['a marketing template with a slot', { ...fresh(), slot: 'kernel.member.invite' }],
      ['not AI drafted', { ...fresh(), ai_drafted: false }],
      ['another creator', { ...fresh(), created_by: other }],
      ['already published', { ...fresh(), published_version: 1 }],
      ['already archived', { ...fresh(), archived_at: '2030-01-01T00:00:00Z' }],
    ];
    for (const [label, row] of bads) expect(await ok('mcp_engage_write', TABLE, 'INSERT', null, row), label).toBe(false);
  });

  it('never lets it change, publish, archive or remove a template, a person\'s or its own', async () => {
    expect(await ok('mcp_engage_write', TABLE, 'UPDATE', fresh(), { ...fresh(), published_version: 1 })).toBe(false);
    expect(await ok('mcp_engage_write', TABLE, 'UPDATE', fresh(), { ...fresh(), archived_at: '2030-01-01T00:00:00Z' })).toBe(false);
    expect(await ok('mcp_engage_write', TABLE, 'UPDATE', fresh(), { ...fresh(), subject: 'edited' })).toBe(false);
    expect(await ok('mcp_engage_write', TABLE, 'UPDATE', { ...fresh(), ai_drafted: false }, { ...fresh(), name: 'edited' })).toBe(false);
    expect(await ok('mcp_engage_write', TABLE, 'DELETE', fresh(), null)).toBe(false);
  });

  it('allows no version row, and not the ads or another kind a template', async () => {
    for (const op of ['INSERT', 'UPDATE', 'DELETE']) {
      expect(await ok('mcp_engage_write', 'ludy_email.template_version', op, op === 'INSERT' ? null : fresh(), op === 'DELETE' ? null : fresh()), `template_version ${op}`).toBe(false);
    }
    expect(await ok('mcp_ads_draft', TABLE, 'INSERT', null, fresh())).toBe(false);
    expect(await ok('mcp_company_draft', TABLE, 'INSERT', null, fresh())).toBe(false);
  });

  it('keeps the AI mark of a template for good: the table\'s own guard refuses to change it, even for a superuser', async () => {
    const c = client as pg.Client;
    // A tenant normally commits only with its audit row (a deferred constraint trigger); this test makes one raw, in a transaction that switches the ordinary triggers off, to have an org to hold the templates. The
    // template guard under test is `ENABLE ALWAYS`, so it still fires.
    await c.query('BEGIN');
    await c.query(`SET LOCAL session_replication_role = replica`);
    const owner = (await c.query<{ id: string }>(`INSERT INTO ludy_kernel.user_account (issuer, subject, email) VALUES ('email-template-draft', $1, $2) RETURNING id`, [randomUUID(), `${randomUUID()}@template-draft.test`])).rows[0]!.id;
    const org = (await c.query<{ org_id: string }>(`INSERT INTO ludy_kernel.tenant (slug, name, created_by) VALUES ($1, 'T', $2) RETURNING org_id`, [`t-${randomUUID().slice(0, 12)}`, owner])).rows[0]!.org_id;
    await c.query('COMMIT');
    const made = await c.query<{ id: string }>(
      `INSERT INTO ludy_email.template (org_id, kind, locale, name, subject, blocks, created_by, ai_drafted)
       VALUES ($1, 'campaign', 'vi', 'Mẫu AI', 'Tiêu đề', '[{"type":"text","text":"x"}]'::jsonb, $2, true) RETURNING id`,
      [org, grantor],
    );
    const id = made.rows[0]!.id;
    await expect(c.query(`UPDATE ludy_email.template SET ai_drafted = false WHERE org_id = $1 AND id = $2`, [org, id])).rejects.toMatchObject({ message: expect.stringContaining('TEMPLATE_IMMUTABLE_FIELDS') });
    // A person's template starts as not AI drafted, and an edit of the name or subject leaves the mark alone.
    const mine = await c.query<{ id: string; ai_drafted: boolean }>(
      `INSERT INTO ludy_email.template (org_id, kind, locale, name, subject, blocks, created_by)
       VALUES ($1, 'campaign', 'vi', 'Mẫu người', 'Tiêu đề', '[{"type":"text","text":"x"}]'::jsonb, $2) RETURNING id, ai_drafted`,
      [org, other],
    );
    expect(mine.rows[0]?.ai_drafted).toBe(false);
    await c.query(`UPDATE ludy_email.template SET name = 'Đổi tên' WHERE org_id = $1 AND id = $2`, [org, mine.rows[0]!.id]);
    const mark = async (templateId: string) => (await c.query<{ ai_drafted: boolean }>(`SELECT ai_drafted FROM ludy_email.template WHERE org_id = $1 AND id = $2`, [org, templateId])).rows[0]?.ai_drafted;
    expect(await mark(mine.rows[0]!.id)).toBe(false);
    // The refused change left the AI template's mark as it was.
    expect(await mark(id)).toBe(true);
  });
});
