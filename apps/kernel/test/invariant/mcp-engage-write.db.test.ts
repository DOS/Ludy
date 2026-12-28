// SPDX-License-Identifier: AGPL-3.0-only
// The sealed write contexts of the Engage coworkers (E2 of #3857, issue #3861; ADR-0051 decisions 10 and 11; the review's N4): what the database lets a company MCP grant do once it holds
// `ludy.engage.write` (kind `mcp_engage_write`) or `ludy.ads.draft` (kind `mcp_ads_draft`).
// - the entry `ludy_kernel.enter_mcp_company_write_context(org, grant, scope)` is the API login's alone with a pinned search path, refuses a read-only transaction, a scope that is not one of the two,
//   a grant without the scope, a revoked, expired, member-bound or demoted grant and another org's, and seals exactly the keys named below (no user, tainted, R1);
// - only the entry, the write guard, the helper that says which rows, the timeline stamp and the next step's guard name a kind of the two;
// - in the sealed engage context the guard lets in only the writes of the commands: the update of a thread's assignee, status, resolution and contact; a note by the grantor; a contact that is `external`; a deal by the
//   grantor and its stage, order and close, and the title, amount and expected close day of an open deal this very grant made (#6624; test/invariant/mcp-deal-update.db.test.ts); a draft quote and its lines; a next step marked done by the grantor or snoozed;
//   nothing else on those tables (not a thread's channel, kind, sender or text, a message,
//   the title, amount or day of a deal this grant did not make or of a closed one, a sent quote, a quote's number, a delete of anything but a draft quote's lines) and nothing on any other table, whatever the table, the statement or the row;
// - in the sealed ads context only a new AI draft of the grantor, for ads, and nothing else (no draft is edited, an AI one included);
// - the other contexts are as they were: a person's own writes of the same rows still pass, and the read context of a company grant still writes its audit row and nothing else.
// Part of the invariant suite; it imports package code under test, never helpers from outside test/invariant/. Set CROVE_TEST_ADMIN_URL to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { DomainError, Runtime, type UserActor } from '@ludy/kernel-runtime';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';
import { auditRoleFunctionExecute, createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const ENTRY = 'ludy_kernel.enter_mcp_company_write_context(uuid,uuid,text)';
const ENGAGE = 'ludy.engage.write';
const ADS = 'ludy.ads.draft';
// A refused statement ends in one of these (the guard first; a table with a rule of its own or a missing privilege may speak before it). What matters is that it never succeeds.
const REFUSED = /AGENT_FORBIDDEN|AGENT_LEASE_REQUIRED|[A-Z_]+_FORBIDDEN|[A-Z_]+_IMMUTABLE|[A-Z_]+_FROZEN|NO_ROW|permission denied|row-level security|violates|null value|CHECK|policy/;
// The tables the engage kind may write at all (and no other), the same list as mcp_write_row_ok's engage branch.
// Graduated into ENGAGE_TABLES in #8187 Step 1 (`ludy_email.consent_event`, `ludy_email.subscription` opt-out-only), #9548 Step 1 (`ludy_crm.enrichment_external_proposal`), #9552 Step 1 (`ludy_crm.company_dossier`, graduated from Step 0 #9611), #9313 Step 1 (`ludy_crm.dy_action_bundle`), #9188 Step 1 (`ludy_crm.deal_stage_history`, graduated from Step 0 #9944), #9894 Slice 1 (`ludy_social.listening_item`, graduated from Step 0 #10002), and #11938 Step 1 (`ludy_crm.pipeline`, graduated from Step 0 #11979).
const ENGAGE_TABLES = ['ludy_crm.booking', 'ludy_crm.company_dossier', 'ludy_crm.deal', 'ludy_crm.deal_next_step', 'ludy_crm.deal_stage_history', 'ludy_crm.dy_action_bundle', 'ludy_crm.enrichment_external_proposal', 'ludy_crm.pipeline', 'ludy_crm.pipeline_stage', 'ludy_crm.quote', 'ludy_crm.quote_line', 'ludy_crm.sales_order_shipment', 'ludy_email.campaign', 'ludy_email.consent_event', 'ludy_email.subscription', 'ludy_email.template', 'ludy_kernel.conversation', 'ludy_kernel.conversation_note', 'ludy_kernel.party', 'ludy_social.listening_item'];
// Step 0 (#13385, Refs #13366): bounded Mode B Vy Routines MCP writes under ludy.engage.write (vy_activity_step for routine_run steps capped at 12/run; vy_routine_run_proposal linking grant-owned proposals to active external_mcp runs). Graduate into ENGAGE_TABLES in Step 1.
const ENGAGE_TABLES_PENDING: readonly string[] = [
  'ludy_kernel.vy_activity_step',
  'ludy_kernel.vy_routine_run_proposal',
];
const ADS_TABLES = ['ludy_ads.ad_campaign_draft'];
// Step 0 (#6826): narrow create-only Notes MCP draft write kind (`mcp_notes_draft_write`) writes `ludy_notes.note` (INSERT only) and no other table.
const NOTES_DRAFT_TABLES = ['ludy_notes.note'];

suite('the sealed write contexts of the Engage coworkers (#3861)', () => {
  const dbName = `ludy_test_mcp_engage_write_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let orgId = '';
  let otherOrg = '';
  const pools: pg.Pool[] = [];
  const users = { owner: '', admin: '', member: '', other: '' };
  const s: Record<string, string> = {};
  let runtime: Runtime;

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }
  const q = <R extends pg.QueryResultRow = pg.QueryResultRow>(text: string, params: unknown[] = []) => admin((c) => c.query<R>(text, params));
  const asApp = async () => {
    const url = new URL(adminUrl);
    url.username = dbIds ? dbIds.roleName('ludy_app') : 'ludy_app';
    url.password = 'test-app-pw';
    const c = createDbClient({ connectionString: url.toString() }, dbIds);
    await c.connect();
    return c;
  };
  async function grant(org: string, user: string, scopes: string[] = ['ludy.read', ENGAGE, ADS], extra = '', kind = 'company') {
    const id = randomUUID();
    await q(
      `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
       VALUES ($1, $2, $3, $5, 'Test client', 'client.example.com', $6::text[], $4, now() ${extra}, now() ${extra} + interval '30 days', $3, $7, $8)`,
      [org, id, user, `oauth-${id}`, `client-${id}`, scopes, kind, kind === 'member' ? user : null],
    );
    return id;
  }

  // One transaction of the API login that has entered a write context of a grant; `fn` runs inside it, each statement tried in a savepoint so a refusal does not end the transaction. `attempt` answers
  // null when the statement succeeded, else the error message.
  async function inWrite<T>(grantId: string, scope: string, fn: (attempt: (sql: string, params?: unknown[]) => Promise<string | null>, c: pg.Client) => Promise<T>): Promise<T> {
    const c = await asApp();
    try {
      await c.query('BEGIN');
      await c.query(`SELECT ludy_kernel.enter_mcp_company_write_context($1::uuid, $2::uuid, $3::text)`, [orgId, grantId, scope]);
      let n = 0;
      const attempt = async (sql: string, params: unknown[] = []) => {
        const sp = `sp_${n++}`;
        await c.query(`SAVEPOINT ${sp}`);
        try {
          const done = await c.query(sql, params);
          await c.query(`RELEASE SAVEPOINT ${sp}`);
          // An update or a delete that no policy lets reach its row changes nothing and raises nothing: that is a refusal too, and a write that was meant to land and did not is a failure.
          return /^\s*(UPDATE|DELETE)/i.test(sql) && done.rowCount === 0 ? 'NO_ROW' : null;
        } catch (error) {
          await c.query(`ROLLBACK TO SAVEPOINT ${sp}`);
          return (error as Error).message;
        }
      };
      return await fn(attempt, c);
    } finally {
      await c.query('ROLLBACK').catch(() => {});
      await c.end();
    }
  }
  // A delete that no policy lets reach its row matches nothing and raises nothing: what must hold is that the row is still there.
  const kept = async (label: string, c: pg.Client, attempt: (sql: string, params?: unknown[]) => Promise<string | null>, table: string, id: string) => {
    const count = async () => (await c.query(`SELECT count(*)::int AS n FROM ${table} WHERE id = $1`, [id])).rows[0].n as number;
    const before = await count();
    expect(before, `${label}: the row exists`).toBe(1);
    const result = await attempt(`DELETE FROM ${table} WHERE org_id = $1 AND id = $2`, [orgId, id]);
    if (result !== null) expect(result, label).toMatch(REFUSED);
    expect(await count(), `${label}: the row is still there`).toBe(1);
  };
  // The rows of a table the context can see, or 0 where it cannot read the table (in a savepoint, so a refusal does not end the transaction).
  const countOf = async (c: pg.Client, table: string): Promise<number> => {
    await c.query('SAVEPOINT counting');
    try {
      const n = (await c.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n as number;
      await c.query('RELEASE SAVEPOINT counting');
      return n;
    } catch {
      await c.query('ROLLBACK TO SAVEPOINT counting');
      return 0;
    }
  };
  const refused = (label: string, message: string | null) => {
    expect(message, `${label}: it must be refused`).not.toBeNull();
    expect(message as string, label).toMatch(REFUSED);
  };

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
    runtime = new Runtime(db, { manifests: TEST_MANIFESTS }).register({ commands: [...kernelCommands], queries: [...kernelQueries({ inboundDomain: 'in.test' })] });
    for (const key of Object.keys(users) as Array<keyof typeof users>) {
      users[key] = await upsertIdentity(db, { issuer: 'mcp-engage-write', subject: key, email: `${key}@mcp-engage-write.test`, name: null });
    }
    orgId = (await createOrg(runtime, { type: 'user', userId: users.owner, aal: 'aal1' }, 'Org A')).orgId;
    otherOrg = (await createOrg(runtime, { type: 'user', userId: users.other, aal: 'aal1' }, 'Org B')).orgId;
    await q(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member')`, [orgId, users.admin, users.member]);
    // The rows the contexts act on, written by the superuser.
    const id = () => randomUUID();
    Object.assign(s, { conv2: id(), deal2: id(), conn: id(), ident: id(), conv: id(), msg: id(), note: id(), party: id(), stageOpen: id(), stageOpen2: id(), stageWon: id(), deal: id(), quoteDraft: id(), quoteSent: id(), step: id(), step2: id(), account: id(), connAds: id(), aiDraft: id(), humanDraft: id() });
    await q(`INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by) VALUES ($1, $2, 'facebook_page', 'ext-1', 'Trang', $3), ($1, $4, 'sandbox_ads', 'act-1', 'QC', $3)`, [orgId, s.conn, users.owner, s.connAds]);
    await q(`INSERT INTO ludy_kernel.conversation_identity (org_id, id, provider, external_user_id, display_name) VALUES ($1, $2, 'facebook', 'u-1-12345678', 'Khách')`, [orgId, s.ident]);
    await q(`INSERT INTO ludy_kernel.conversation (org_id, id, channel_connection_id, kind, external_thread_id, identity_id, last_seq, last_message_at, last_inbound_at) VALUES ($1, $2, $3, 'comment_thread', 't-1', $4, 1, now(), now())`, [orgId, s.conv, s.conn, s.ident]);
    await q(`INSERT INTO ludy_kernel.conversation (org_id, id, channel_connection_id, kind, external_thread_id, identity_id, last_seq, last_message_at, last_inbound_at, status, resolved_at, resolved_by) VALUES ($1, $2, $3, 'comment_thread', 't-2', $4, 1, now(), now(), 'resolved', now(), $5)`, [orgId, s.conv2, s.conn, s.ident, users.admin]);
    await q(`INSERT INTO ludy_kernel.conversation_message (org_id, id, conversation_id, channel_connection_id, kind, seq, direction, sent_at, author_kind, body, tainted, author_identity_id) VALUES ($1, $2, $3, $4, 'comment_thread', 1, 'in', now(), 'contact', 'Xin chào', true, $5)`, [orgId, s.msg, s.conv, s.conn, s.ident]);
    await q(`INSERT INTO ludy_kernel.conversation_note (org_id, id, conversation_id, author_user_id, body) VALUES ($1, $2, $3, $4, 'ghi chú của người')`, [orgId, s.note, s.conv, users.owner]);
    await q(`INSERT INTO ludy_kernel.party (org_id, id, kind, name, source_trust) VALUES ($1, $2, 'person', 'Khách A', 'user')`, [orgId, s.party]);
    await q(`INSERT INTO ludy_crm.pipeline_stage (org_id, id, name, kind, position) VALUES ($1, $2, 'Mới', 'open', 1), ($1, $3, 'Đang bàn', 'open', 2), ($1, $4, 'Thắng', 'won', 3)`, [orgId, s.stageOpen, s.stageOpen2, s.stageWon]);
    await q(`INSERT INTO ludy_crm.deal (org_id, id, party_id, title, amount, stage_id, sort_key, created_by, updated_by) VALUES ($1, $2, $3, 'Cơ hội', 1000000, $4, 'a0', $5, $5)`, [orgId, s.deal, s.party, s.stageOpen, users.owner]);
    await q(`INSERT INTO ludy_crm.deal (org_id, id, party_id, title, amount, stage_id, sort_key, created_by, updated_by) VALUES ($1, $2, $3, 'Cơ hội hai', 2000000, $4, 'a1', $5, $5)`, [orgId, s.deal2, s.party, s.stageOpen, users.owner]);
    await q(`INSERT INTO ludy_crm.quote (org_id, id, deal_id, party_id, valid_until, created_by) VALUES ($1, $2, $3, $4, '2031-01-31', $5)`, [orgId, s.quoteDraft, s.deal, s.party, users.owner]);
    const entity = (await q<{ id: string }>(`SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 LIMIT 1`, [orgId])).rows[0]?.id ?? null;
    await q(`INSERT INTO ludy_crm.quote (org_id, id, deal_id, party_id, valid_until, created_by, status, number, sent_at, sent_via, issuer_entity_id, buyer_name) VALUES ($1, $2, $3, $4, '2031-01-31', $5, 'sent', 'BG-2031-0001', now(), 'link', $6, 'Khách A')`, [orgId, s.quoteSent, s.deal, s.party, users.owner, entity]);
    await q(`INSERT INTO ludy_crm.deal_next_step (org_id, id, deal_id, reason, since_on) VALUES ($1, $2, $3, 'no_activity', '2026-10-01'), ($1, $5, $4, 'past_close', '2026-10-02')`, [orgId, s.step, s.deal, s.deal2, s.step2]);
    await q(`INSERT INTO ludy_ads.ad_account (org_id, id, channel_connection_id, provider, external_account_id, name, backfill_from, currency, time_zone) VALUES ($1, $2, $3, 'sandbox_ads', 'act-1', 'QC', '2025-10-01', 'VND', 'Asia/Ho_Chi_Minh')`, [orgId, s.account, s.connAds]);
    await q(`INSERT INTO ludy_ads.ad_campaign_draft (org_id, id, ad_account_id, name, objective, created_by, origin, ai_fields) VALUES ($1, $2, $3, 'AI', 'traffic', $4, 'ai', ARRAY['name']), ($1, $5, $3, 'Người', 'traffic', $4, 'human', ARRAY[]::text[])`, [orgId, s.aiDraft, s.account, users.owner, s.humanDraft]);
  }, 240_000);

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('gives the entry to the API login alone, with a pinned search path, and lets only six functions name a kind of the two', async () => {
    await admin(async (c) => {
      const { rows: logins, activeAllowed } = await auditRoleFunctionExecute(c, dbIds, ENTRY, ['crove_app'], 'non_system');
      expect(logins.some((r) => r.rolname === activeAllowed[0] && r.ok), `active role ${activeAllowed[0]} execute the write entry`).toBe(true);
      for (const { rolname, ok, expected } of logins) {
        expect(ok, `${rolname} execute the write entry`).toBe(expected);
      }
      expect((await c.query(`SELECT has_function_privilege('public', '${ENTRY}', 'EXECUTE') AS ok`)).rows[0].ok).toBe(false);
      expect((await c.query(`SELECT proconfig FROM pg_proc WHERE oid = '${ENTRY}'::regprocedure`)).rows[0].proconfig).toEqual(['search_path=pg_catalog, pg_temp']);
      // The helper that says which rows is no login's to call.
      const { rows: helperLogins } = await auditRoleFunctionExecute(
        c,
        dbIds,
        'ludy_kernel.mcp_write_row_ok(text,text,text,jsonb,jsonb,uuid)',
        [],
        'non_system',
      );
      expect(helperLogins.length).toBeGreaterThan(0);
      for (const { rolname, ok, expected } of helperLogins) {
        expect(ok, `${rolname} execute mcp_write_row_ok`).toBe(expected);
      }
      const { rows } = await c.query(
        `SELECT p.oid::regprocedure::text AS n FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND p.prokind IN ('f', 'p') AND pg_get_functiondef(p.oid) ~ '''(mcp_engage_write|mcp_ads_draft)''' ORDER BY 1`,
      );
      expect(rows.map((r) => r.n).sort()).toEqual([
        'ludy_crm.deal_next_step_guard()',
        'ludy_kernel.activity_stamp_agent()',
        'ludy_kernel.agent_write_guard()',
        'ludy_kernel.ctx_mcp_engage_write()',
        'ludy_kernel.enter_mcp_company_write_context(uuid,uuid,text)',
        'ludy_kernel.mcp_write_row_ok(text,text,text,jsonb,jsonb,uuid)',
      ].sort());
      // The net above matches the kinds as quoted literals only; a function that asked the one question through the helper, with no literal of its own, would slip through it (#4155, item 3). The functions whose
      // definition names the helper are exactly the helper itself, the two triggers of the origin marks (20270123300000), which stamp a row written under the engage kind, and the deal grant trigger (#6624). A new one is a visible, reviewed addition.
      const callers = (
        await c.query(
          `SELECT p.oid::regprocedure::text AS n FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
           WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND p.prokind IN ('f', 'p') AND pg_get_functiondef(p.oid) ~ 'ctx_mcp_engage_write' ORDER BY 1`,
        )
      ).rows;
      // The fourth is the deal grant trigger of #6624 (`mcp_deal_grant`, migration 20270504140000): it stamps `ludy_crm.deal.ai_grant_id` from the sealed context at insert and checks the grant on an edit of a deal's title, amount or day.
      // The fifth is the link-mark trigger of #8188 (`conversation_party_linked_by_stamp`): it stamps `ludy_kernel.conversation.party_linked_by` as 'grant' for every link made from the sealed context, so a thread a connected app
      // linked is never taken for one a person linked. Step 0 of the landing (as for #6624): this list lets it in only when it exists, so it passes on dev before the trigger and with it after; the exact list comes with the migration.
      // `ludy_kernel.conversation_intent_guard()` (#8175 PR 2, graduated from Step 0 #8246): allows `ludy_conversation_set_intent` to set or clear closed-enum `intent` in the grantor's name under `ludy.engage.write`.
      // `ludy_crm.booking_no_show_guard()` (#8185, graduated from Step 0 #8418): enforces ended-confirmed-only `no_show` transitions, 24h undo window, and grantor attribution under `ctx_mcp_engage_write()`.
      // `ludy_email.chat_opt_out_suppress(uuid,uuid)` (#8187, graduated from Step 0 #8512): narrow SECURITY DEFINER helper that records a `marketing` / `unsubscribe_all` suppression row for a chat contact after validating the sealed engage write or member context, the party, and the inbound message.
      const linkMark = (await c.query(`SELECT to_regprocedure('ludy_kernel.conversation_party_linked_by_stamp()') IS NOT NULL AS here`)).rows[0].here as boolean;
      // Step 0 (#13385, Refs #13366): optional pending Mode B Vy Routines trigger guard enforcing external_mcp run ownership, wake_deadline_at, step cap (12/run), and grant-owned proposal linkage under ctx_mcp_engage_write().
      const pendingCallers: readonly string[] = ['ludy_kernel.vy_routine_mcp_guard()'];
      const requiredCallers = [
        'ludy_crm.booking_no_show_guard()',
        'ludy_crm.company_dossier_guard()',
        'ludy_crm.enrichment_external_proposal_guard()',
        'ludy_email.chat_opt_out_suppress(uuid,uuid)',
        'ludy_kernel.conversation_intent_guard()',
        ...(linkMark ? ['ludy_kernel.conversation_party_linked_by_stamp()'] : []),
        'ludy_kernel.ctx_mcp_engage_write()',
        'ludy_kernel.mcp_deal_grant()',
        'ludy_kernel.mcp_origin_stamp_insert()',
        'ludy_kernel.mcp_origin_stamp_update()',
        'ludy_social.listening_item_guard()',
      ];
      const callerNames = callers.map((r) => r.n);
      expect(callerNames.filter((n) => !pendingCallers.includes(n))).toEqual(requiredCallers);
      expect(callerNames.filter((n) => !requiredCallers.includes(n) && !pendingCallers.includes(n))).toEqual([]);
      // The helper reads the sealed context as the tenant login itself (#4155, item 2): not a definer, with a pinned search path.
      expect((await c.query(`SELECT prosecdef, proconfig FROM pg_proc WHERE oid = 'ludy_kernel.ctx_mcp_engage_write()'::regprocedure`)).rows[0]).toEqual({ prosecdef: false, proconfig: ['search_path=pg_catalog, pg_temp'] });
      // The engage kind is asked about in policies of exactly these tables, through the one function and never by reading the sealed key, and only by read or write checks the engage kind passes.
      // Step 0 (#13385, Refs #13366): optional pending RLS policies for Mode B Vy Routines scoped reads (org-wide routines and active external_mcp non-private runs). Required policies stay exact; graduate in Step 1.
      const pendingPolicies: readonly string[] = [
        'ludy_kernel.vy_routine.vy_routine_scope',
        'ludy_kernel.vy_routine_run.vy_routine_run_parent_visibility',
      ];
      const requiredPolicies = [
        'ludy_crm.deal_next_step.deal_next_step_update',
        'ludy_crm.quote.quote_insert',
        'ludy_crm.quote.quote_update',
        'ludy_crm.quote_line.quote_line_delete',
        'ludy_crm.quote_line.quote_line_insert',
        'ludy_kernel.conversation.conversation_scope_read',
        'ludy_kernel.conversation.conversation_scope_update',
        'ludy_kernel.conversation_message.conversation_message_scope_read',
        'ludy_kernel.conversation_note.conversation_note_scope',
      ].sort();
      const pol = (await c.query(`SELECT schemaname || '.' || tablename AS t, policyname AS n FROM pg_policies WHERE coalesce(qual, '') || coalesce(with_check, '') ~ '(ctx_mcp_engage_write|mcp_engage_write|mcp_ads_draft)' ORDER BY 1, 2`)).rows;
      const policyNames = pol.map((r) => `${r.t}.${r.n}`).sort();
      expect(policyNames.filter((n) => !pendingPolicies.includes(n))).toEqual(requiredPolicies);
      expect(policyNames.filter((n) => !requiredPolicies.includes(n) && !pendingPolicies.includes(n))).toEqual([]);
      // None of them reads the sealed context itself, and the ads kind is in no policy. The function is for the tenant roles (a definer role inherits it) and no other login.
      expect((await c.query(`SELECT count(*)::int AS n FROM pg_policies WHERE schemaname || '.' || tablename || '.' || policyname IN ('ludy_crm.quote.quote_insert', 'ludy_crm.quote_line.quote_line_insert', 'ludy_crm.deal_next_step.deal_next_step_update', 'ludy_kernel.conversation_note.conversation_note_scope', 'ludy_kernel.vy_routine.vy_routine_scope', 'ludy_kernel.vy_routine_run.vy_routine_run_parent_visibility') AND coalesce(qual, '') || coalesce(with_check, '') ~ 'ctx_verified'`)).rows[0].n).toBe(0);
      expect((await c.query(`SELECT count(*)::int AS n FROM pg_policies WHERE coalesce(qual, '') || coalesce(with_check, '') ~ 'mcp_ads_draft'`)).rows[0].n).toBe(0);
      // The tenant role evaluates the policies, so it may call it (the logins that inherit it can too, as they can every policy helper); PUBLIC may not, and the function reads nothing but the sealed context.
      for (const [rolname, expected] of [['ludy_tenant', true], ['public', false]] as const) {
        const ok = (await c.query(`SELECT has_function_privilege($1, 'ludy_kernel.ctx_mcp_engage_write()', 'EXECUTE') AS ok`, [rolname])).rows[0].ok as boolean;
        expect(ok, `${rolname} execute ctx_mcp_engage_write`).toBe(expected);
      }
      // Step 0 (#6826): unconditionally pin functions and policies referencing `mcp_notes_draft_write` or `ctx_mcp_notes_draft_write`
      // (empty before Step 1; exact functions, callers, helper attributes, and RESTRICTIVE `INSERT`/`SELECT` policies once Step 1 lands).
      const hasNotesDraftHelper = (await c.query<{ ok: boolean }>(`SELECT to_regprocedure('ludy_kernel.ctx_mcp_notes_draft_write()') IS NOT NULL AS ok`)).rows[0]?.ok === true;
      const notesKindRows = (
        await c.query<{ n: string }>(
          `SELECT p.oid::regprocedure::text AS n FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
           WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND p.prokind IN ('f', 'p') AND pg_get_functiondef(p.oid) ~ '''mcp_notes_draft_write''' ORDER BY 1`,
        )
      ).rows;
      const notesPol = (
        await c.query<{ t: string; n: string; cmd: string; permissive: string }>(
          `SELECT schemaname || '.' || tablename AS t, policyname AS n, cmd, permissive
           FROM pg_policies
           WHERE coalesce(qual, '') || coalesce(with_check, '') ~ '(ctx_mcp_notes_draft_write|mcp_notes_draft_write)'
           ORDER BY 1, 2`,
        )
      ).rows;
      if (!hasNotesDraftHelper) {
        expect(notesKindRows.map((r) => r.n)).toEqual([]);
        expect(notesPol.map((r) => `${r.t}.${r.n}`)).toEqual([]);
      } else {
        expect(notesKindRows.map((r) => r.n).sort()).toEqual([
          'ludy_kernel.agent_write_guard()',
          'ludy_kernel.ctx_mcp_notes_draft_write()',
          'ludy_kernel.enter_mcp_company_write_context(uuid,uuid,text)',
          'ludy_kernel.mcp_write_row_ok(text,text,text,jsonb,jsonb,uuid)',
        ].sort());
        const notesCallers = (
          await c.query<{ n: string }>(
            `SELECT p.oid::regprocedure::text AS n FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
             WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND p.prokind IN ('f', 'p') AND pg_get_functiondef(p.oid) ~ 'ctx_mcp_notes_draft_write' ORDER BY 1`,
          )
        ).rows;
        expect(notesCallers.map((r) => r.n).sort()).toEqual(['ludy_kernel.ctx_mcp_notes_draft_write()', 'ludy_notes.note_mcp_stamp()'].sort());
        expect((await c.query(`SELECT prosecdef, proconfig FROM pg_proc WHERE oid = 'ludy_kernel.ctx_mcp_notes_draft_write()'::regprocedure`)).rows[0]).toEqual({
          prosecdef: false,
          proconfig: ['search_path=pg_catalog, pg_temp'],
        });
        expect(notesPol.map((r) => `${r.t}.${r.n}:${r.cmd}:${r.permissive}`).sort()).toEqual([
          'ludy_notes.note.note_insert:INSERT:RESTRICTIVE',
          'ludy_notes.note.note_read:SELECT:RESTRICTIVE',
        ]);
        for (const [rolname, expected] of [['ludy_tenant', true], ['public', false]] as const) {
          const ok = (await c.query(`SELECT has_function_privilege($1, 'ludy_kernel.ctx_mcp_notes_draft_write()', 'EXECUTE') AS ok`, [rolname])).rows[0].ok as boolean;
          expect(ok, `${rolname} execute ctx_mcp_notes_draft_write`).toBe(expected);
        }
      }
    });
  });

  it('enters only for a live company grant that holds the scope it names, in a transaction that may write, with no user, at R1, tainted', async () => {
    const live = await grant(orgId, users.owner);
    const c = await asApp();
    try {
      await c.query('BEGIN');
      const got = (await c.query(`SELECT ludy_kernel.enter_mcp_company_write_context($1::uuid, $2::uuid, $3::text) AS got`, [orgId, live, ENGAGE])).rows[0].got;
      expect(got).toEqual({ role: 'owner', grantor: users.owner, maxRisk: 'R1', tainted: true, scope: ENGAGE });
      expect((await c.query(`SELECT ludy_kernel.ctx_user_id() AS u, ludy_kernel.ctx_actor_type() AS t`)).rows[0]).toEqual({ u: null, t: 'agent' });
      // The whole seal, key by key: a key added, dropped or changed is a change to what an engage grant may do.
      expect(JSON.parse((await c.query(`SELECT current_setting('ludy.ctx') AS ctx`)).rows[0].ctx as string)).toEqual({
        v: 1, org: orgId, actor: 'agent', user: null, role: 'owner', agent: live, run: null, position: null, module: 'kernel', max_risk: 'R1', tainted: true, le_scope: ['*'], flags: [],
        kind: 'mcp_engage_write', grantor: users.owner, scope: ENGAGE,
      });
      await c.query('ROLLBACK');
      await c.query('BEGIN');
      await c.query(`SELECT ludy_kernel.enter_mcp_company_write_context($1::uuid, $2::uuid, $3::text)`, [orgId, live, ADS]);
      expect(JSON.parse((await c.query(`SELECT current_setting('ludy.ctx') AS ctx`)).rows[0].ctx as string)).toMatchObject({ module: 'ads', kind: 'mcp_ads_draft', user: null, tainted: true, max_risk: 'R1', scope: ADS });
      await c.query('ROLLBACK');
      await c.query('BEGIN READ ONLY');
      await expect(c.query(`SELECT ludy_kernel.enter_mcp_company_write_context($1::uuid, $2::uuid, $3::text)`, [orgId, live, ENGAGE])).rejects.toThrow(/MCP_WRITE_READ_ONLY/);
      await c.query('ROLLBACK');
      const refusal = async (id: string, scope = ENGAGE, org = orgId) => {
        await c.query('BEGIN');
        try {
          await c.query(`SELECT ludy_kernel.enter_mcp_company_write_context($1::uuid, $2::uuid, $3::text)`, [org, id, scope]);
          return null;
        } catch (error) {
          return (error as Error).message;
        } finally {
          await c.query('ROLLBACK');
        }
      };
      // A scope that is not one of the two (the social draft has its own entry, the read scope no write context), a grant without the scope it names.
      for (const scope of ['ludy.social.draft', 'ludy.read', 'ludy.member.read', 'ludy.write', '']) expect(await refusal(live, scope), scope).toBe('MCP_GRANT_SCOPE');
      expect(await refusal(await grant(orgId, users.owner, ['ludy.read', ADS]), ENGAGE)).toBe('MCP_GRANT_SCOPE');
      expect(await refusal(await grant(orgId, users.owner, ['ludy.read', ENGAGE]), ADS)).toBe('MCP_GRANT_SCOPE');
      const revoked = await grant(orgId, users.owner);
      await q('UPDATE ludy_kernel.agent_grant SET revoked_at = now() WHERE id = $1', [revoked]);
      expect(await refusal(revoked)).toBe('MCP_GRANT_REVOKED');
      expect(await refusal(await grant(orgId, users.owner, ['ludy.read', ENGAGE], '- interval \'40 days\''))).toBe('MCP_GRANT_EXPIRED');
      // A member of the org is not in standing; another org's id and an unknown id find nothing; a member-bound grant is no company grant.
      expect(await refusal(await grant(orgId, users.member))).toBe('MCP_GRANT_INVALID');
      expect(await refusal(live, ENGAGE, otherOrg)).toBe('MCP_GRANT_INVALID');
      expect(await refusal(randomUUID())).toBe('MCP_GRANT_INVALID');
      expect(await refusal(await grant(orgId, users.owner, ['ludy.member.read'], '', 'member'))).toBe('MCP_GRANT_NOT_COMPANY');
    } finally {
      await c.end();
    }
  });

  it('lets the engage context update a thread\'s assignee, status, resolution and contact, and nothing else of it, and read its messages', async () => {
    const g = await grant(orgId, users.owner);
    // Pre-label s.conv2 as another member so we verify an unrelated update under mcp_engage_write preserves intent_set_by (#8175 PR 2).
    await q(`UPDATE ludy_kernel.conversation SET intent = 'question', intent_set_by = $2, intent_set_at = now() WHERE org_id = $3 AND id = $1`, [s.conv2, users.admin, orgId]);
    await inWrite(g, ENGAGE, async (attempt, c) => {
      expect((await c.query(`SELECT count(*)::int AS n FROM ludy_kernel.conversation_message WHERE conversation_id = $1`, [s.conv])).rows[0].n).toBe(1);
      expect(await attempt(`UPDATE ludy_kernel.conversation SET assignee_user_id = $2, updated_at = now() WHERE org_id = $3 AND id = $1`, [s.conv, users.admin, orgId])).toBeNull();
      expect(await attempt(`UPDATE ludy_kernel.conversation SET status = 'resolved', resolved_at = now(), resolved_by = $2, updated_at = now() WHERE org_id = $3 AND id = $1`, [s.conv, users.owner, orgId])).toBeNull();
      expect(await attempt(`UPDATE ludy_kernel.conversation SET party_id = $2, updated_at = now() WHERE org_id = $3 AND id = $1`, [s.conv, s.party, orgId])).toBeNull();
      // Closed-enum intent may be set in the grantor's name and cleared cleanly (#8175 PR 2), never forged for another member or set to free text.
      expect(await attempt(`UPDATE ludy_kernel.conversation SET intent = 'order_or_price', intent_set_by = $2, intent_set_at = now(), updated_at = now() WHERE org_id = $3 AND id = $1`, [s.conv, users.owner, orgId])).toBeNull();
      refused('intent attributed to another member', await attempt(`UPDATE ludy_kernel.conversation SET intent = 'question', intent_set_by = $2, intent_set_at = now(), updated_at = now() WHERE org_id = $3 AND id = $1`, [s.conv, users.admin, orgId]));
      refused('intent cleared while keeping intent_set_by', await attempt(`UPDATE ludy_kernel.conversation SET intent = NULL, intent_set_at = NULL, updated_at = now() WHERE org_id = $2 AND id = $1`, [s.conv, orgId]));
      refused('invalid intent outside closed enum', await attempt(`UPDATE ludy_kernel.conversation SET intent = 'free_text', intent_set_by = $2, intent_set_at = now(), updated_at = now() WHERE org_id = $3 AND id = $1`, [s.conv, users.owner, orgId]));
      expect(await attempt(`UPDATE ludy_kernel.conversation SET intent = NULL, intent_set_by = NULL, intent_set_at = NULL, updated_at = now() WHERE org_id = $2 AND id = $1`, [s.conv, orgId])).toBeNull();
      // A thread another member resolved or labeled keeps them when only its assignee or contact changes; the grantor becomes the resolver only when the resolution itself changes.
      expect(await attempt(`UPDATE ludy_kernel.conversation SET assignee_user_id = $2, updated_at = now() WHERE org_id = $3 AND id = $1`, [s.conv2, users.owner, orgId])).toBeNull();
      expect((await c.query(`SELECT resolved_by, intent_set_by FROM ludy_kernel.conversation WHERE id = $1`, [s.conv2])).rows[0]).toEqual({ resolved_by: users.admin, intent_set_by: users.admin });
      refused('a resolution taken over by the grantor without reopening it', await attempt(`UPDATE ludy_kernel.conversation SET resolved_by = $2 WHERE org_id = $3 AND id = $1`, [s.conv2, users.member, orgId]));
      for (const [label, set] of [
        ['its channel', `channel_connection_id = '${randomUUID()}'`],
        ['its kind', `kind = 'direct'`],
        ['its sender', `identity_id = NULL`],
        ['its external id', `external_thread_id = 'x'`],
        ['its counter', `last_seq = 9`],
        ['its subject', `subject = 'đổi chủ đề'`],
        ['its reply window', `reply_window_until = now()`],
        ['a status that is not one', `status = 'archived'`],
        ['a resolver that is not the grantor', `resolved_by = '${users.admin}'`],
        ['its sender mark', `sender_unverified = true`],
      ] as const) {
        refused(`a thread with ${label} changed`, await attempt(`UPDATE ludy_kernel.conversation SET ${set} WHERE org_id = $2 AND id = $1`, [s.conv, orgId]));
      }
      await kept('a thread deleted', c, attempt, 'ludy_kernel.conversation', s.conv as string);
      refused('a thread made', await attempt(`INSERT INTO ludy_kernel.conversation (org_id, id, channel_connection_id, kind, external_thread_id, last_seq) VALUES ($1, $2, $3, 'comment_thread', 'made', 0)`, [orgId, randomUUID(), s.conn]));
      // A message is never written, edited or removed.
      refused('a message made', await attempt(`INSERT INTO ludy_kernel.conversation_message (org_id, id, conversation_id, channel_connection_id, kind, seq, direction, sent_at, author_kind, body) VALUES ($1, $2, $3, $4, 'comment_thread', 2, 'out', now(), 'member', 'x')`, [orgId, randomUUID(), s.conv, s.conn]));
      refused('a message edited', await attempt(`UPDATE ludy_kernel.conversation_message SET body = 'sửa' WHERE org_id = $2 AND id = $1`, [s.msg, orgId]));
      await kept('a message deleted', c, attempt, 'ludy_kernel.conversation_message', s.msg as string);
      // A note, by the grantor, never edited or removed, and not on a thread of another org.
      expect(await attempt(`INSERT INTO ludy_kernel.conversation_note (org_id, id, conversation_id, author_user_id, body) VALUES ($1, $2, $3, $4, 'Dy ghi')`, [orgId, randomUUID(), s.conv, users.owner])).toBeNull();
      refused('a note by someone else', await attempt(`INSERT INTO ludy_kernel.conversation_note (org_id, id, conversation_id, author_user_id, body) VALUES ($1, $2, $3, $4, 'giả')`, [orgId, randomUUID(), s.conv, users.admin]));
      refused('a note edited', await attempt(`UPDATE ludy_kernel.conversation_note SET body = 'sửa' WHERE org_id = $2 AND id = $1`, [s.note, orgId]));
      await kept('a note deleted', c, attempt, 'ludy_kernel.conversation_note', s.note as string);
    });
  });

  it('lets the engage context add a contact that is external, a deal of the grantor and its stage, and nothing else of them', async () => {
    const g = await grant(orgId, users.owner);
    await inWrite(g, ENGAGE, async (attempt, c) => {
      expect(await attempt(`INSERT INTO ludy_kernel.party (org_id, id, kind, name, source_trust) VALUES ($1, $2, 'person', 'Dy thêm', 'external')`, [orgId, randomUUID()])).toBeNull();
      for (const trust of ['user', 'system']) refused(`a contact that is ${trust}`, await attempt(`INSERT INTO ludy_kernel.party (org_id, id, kind, name, source_trust) VALUES ($1, $2, 'person', 'Giả', $3)`, [orgId, randomUUID(), trust]));
      refused('a contact edited', await attempt(`UPDATE ludy_kernel.party SET name = 'đổi tên' WHERE org_id = $2 AND id = $1`, [s.party, orgId]));
      refused('a contact\'s email edited', await attempt(`UPDATE ludy_kernel.party SET email = 'doi@example.com' WHERE org_id = $2 AND id = $1`, [s.party, orgId]));
      await kept('a contact deleted', c, attempt, 'ludy_kernel.party', s.party as string);
      // A deal by the grantor, then its stage, order and close.
      expect(await attempt(`INSERT INTO ludy_crm.deal (org_id, id, party_id, title, amount, stage_id, sort_key, created_by, updated_by) VALUES ($1, $2, $3, 'Mới', 5, $4, 'b0', $5, $5)`, [orgId, randomUUID(), s.party, s.stageOpen, users.owner])).toBeNull();
      refused('a deal made in another\'s name', await attempt(`INSERT INTO ludy_crm.deal (org_id, id, party_id, title, amount, stage_id, sort_key, created_by, updated_by) VALUES ($1, $2, $3, 'Giả', 5, $4, 'b1', $5, $5)`, [orgId, randomUUID(), s.party, s.stageOpen, users.admin]));
      expect(await attempt(`UPDATE ludy_crm.deal SET stage_id = $2, sort_key = 'c0', version = version + 1, updated_by = $3, updated_at = now() WHERE org_id = $4 AND id = $1`, [s.deal, s.stageOpen2, users.owner, orgId])).toBeNull();
      expect(await attempt(`UPDATE ludy_crm.deal SET stage_id = $2, closed_at = now(), version = version + 1, updated_by = $3, updated_at = now() WHERE org_id = $4 AND id = $1`, [s.deal, s.stageWon, users.owner, orgId])).toBeNull();
      for (const [label, set] of [
        ['its title', `title = 'đổi'`],
        ['its amount', `amount = 1`],
        ['its customer', `party_id = '${randomUUID()}'`],
        ['its owner', `owner_user_id = '${users.admin}'`],
        ['its expected close', `expected_close = '2030-01-01'`],
        ['its maker', `created_by = '${users.admin}'`],
      ] as const) {
        refused(`a deal with ${label} changed`, await attempt(`UPDATE ludy_crm.deal SET ${set}, updated_by = $2 WHERE org_id = $3 AND id = $1`, [s.deal, users.owner, orgId]));
      }
      // The rebalance of a crowded stage changes the order of other deals and nothing else of them (they keep whoever changed them last).
      expect(await attempt(`UPDATE ludy_crm.deal SET sort_key = 'd0' WHERE org_id = $2 AND id = $1`, [s.deal2, orgId])).toBeNull();
      refused('an order change that also renames', await attempt(`UPDATE ludy_crm.deal SET sort_key = 'd1', title = 'đổi' WHERE org_id = $2 AND id = $1`, [s.deal2, orgId]));
      refused('a deal moved in another\'s name', await attempt(`UPDATE ludy_crm.deal SET stage_id = $2, updated_by = $3 WHERE org_id = $4 AND id = $1`, [s.deal, s.stageOpen, users.admin, orgId]));
      await kept('a deal deleted', c, attempt, 'ludy_crm.deal', s.deal as string);
      // The default stages of a first use are the one other row of the pipeline, exactly as the code names them; never a stage of the agent's own, and a stage is never changed or removed.
      expect(await attempt(`INSERT INTO ludy_crm.pipeline_stage (org_id, name, kind, position) VALUES ($1, 'Thương lượng', 'open', 4)`, [orgId])).toBeNull();
      refused('a stage of its own', await attempt(`INSERT INTO ludy_crm.pipeline_stage (org_id, name, kind, position) VALUES ($1, 'Giai đoạn riêng', 'open', 9)`, [orgId]));
      refused('a default stage in another place', await attempt(`INSERT INTO ludy_crm.pipeline_stage (org_id, name, kind, position) VALUES ($1, 'Thương lượng', 'open', 9)`, [orgId]));
      refused('a default stage of another kind', await attempt(`INSERT INTO ludy_crm.pipeline_stage (org_id, name, kind, position) VALUES ($1, 'Thương lượng', 'lost', 4)`, [orgId]));
      refused('a stage renamed', await attempt(`UPDATE ludy_crm.pipeline_stage SET name = 'đổi' WHERE org_id = $2 AND id = $1`, [s.stageOpen, orgId]));
      await kept('a stage deleted', c, attempt, 'ludy_crm.pipeline_stage', s.stageWon as string);
    });
  });

  // Step 1 (#11938): graduated from Step 0 (#11979). Enforces default-only pipeline creation under mcp_engage_write,
  // refuses malformed/non-default/archived pipelines, UPDATE/DELETE, agent stage inserts into human/archived pipelines,
  // and verifies positive first-deal default-pipeline bootstrap and cross-org isolation.
  it('never lets the engage context add a sales pipeline of its own, or change or remove one, and scopes default stages to the active default pipeline (#11938)', async () => {
    // The stages seeded above name no pipeline: each one is in the org's default pipeline all the same.
    const seeded = [s.stageOpen, s.stageOpen2, s.stageWon];
    const homes = (
      await q<{ stage: string; pipeline: string; is_default: boolean }>(
        `SELECT st.id AS stage, p.id AS pipeline, p.is_default FROM ludy_crm.pipeline_stage st JOIN ludy_crm.pipeline p ON p.org_id = st.org_id AND p.id = st.pipeline_id WHERE st.org_id = $1 AND st.id = ANY ($2::uuid[])`,
        [orgId, seeded],
      )
    ).rows;
    expect(homes.map((h) => h.stage).sort()).toEqual([...seeded].sort());
    expect(homes.every((h) => h.is_default), 'the pipeline of the seeded stages is the default one').toBe(true);
    expect(new Set(homes.map((h) => h.pipeline)).size).toBe(1);
    const pipeline = homes[0]?.pipeline as string;

    // Seed a human non-default pipeline and an archived pipeline in orgId, plus a foreign pipeline in otherOrg, cleaned up in finally.
    const humanPipeline = randomUUID();
    const archivedPipeline = randomUUID();
    const foreignPipeline = randomUUID();
    await q(
      `INSERT INTO ludy_crm.pipeline (org_id, id, name, is_default, position, archived_at) VALUES
         ($1, $2, 'Bán sỉ B2B', false, 2, NULL),
         ($1, $3, 'Quy trình cũ', false, 3, now())`,
      [orgId, humanPipeline, archivedPipeline],
    );
    try {
      const g = await grant(orgId, users.owner);
      await inWrite(g, ENGAGE, async (attempt, c) => {
        // DEFAULT VALUES stays refused by the guard itself.
        expect(await attempt(`INSERT INTO ludy_crm.pipeline DEFAULT VALUES`), 'DEFAULT VALUES on pipeline').toMatch(/AGENT_FORBIDDEN|permission denied/);
        // Malformed default-pipeline fields are all refused by the guard itself (before any unique constraint).
        for (const isDefault of [false, true]) {
          const result = await attempt(`INSERT INTO ludy_crm.pipeline (org_id, id, name, is_default, position) VALUES ($1, $2, 'Quy trình riêng', $3, 9)`, [orgId, randomUUID(), isDefault]);
          expect(result, `a pipeline of its own, default: ${isDefault}`).toMatch(/AGENT_FORBIDDEN|permission denied/);
        }
        expect(
          await attempt(`INSERT INTO ludy_crm.pipeline (org_id, id, name, is_default, position) VALUES ($1, $2, 'Quy trình bán hàng', false, 1)`, [orgId, randomUUID()]),
          'exact name but non-default',
        ).toMatch(/AGENT_FORBIDDEN|permission denied/);
        expect(
          await attempt(`INSERT INTO ludy_crm.pipeline (org_id, id, name, is_default, position) VALUES ($1, $2, 'Quy trình bán hàng', true, 2)`, [orgId, randomUUID()]),
          'default with position <> 1',
        ).toMatch(/AGENT_FORBIDDEN|permission denied/);
        expect(
          await attempt(`INSERT INTO ludy_crm.pipeline (org_id, id, name, is_default, position, archived_at) VALUES ($1, $2, 'Quy trình bán hàng', true, 1, now())`, [orgId, randomUUID()]),
          'default with archived_at set',
        ).toMatch(/AGENT_FORBIDDEN|permission denied/);
        // Zero UPDATE or DELETE on any pipeline.
        refused('a pipeline renamed', await attempt(`UPDATE ludy_crm.pipeline SET name = 'đổi' WHERE org_id = $2 AND id = $1`, [pipeline, orgId]));
        refused('a pipeline repositioned', await attempt(`UPDATE ludy_crm.pipeline SET position = 4 WHERE org_id = $2 AND id = $1`, [humanPipeline, orgId]));
        refused('a pipeline archived', await attempt(`UPDATE ludy_crm.pipeline SET archived_at = now() WHERE org_id = $2 AND id = $1`, [humanPipeline, orgId]));
        await kept('a pipeline deleted', c, attempt, 'ludy_crm.pipeline', pipeline);
        await kept('a non-default pipeline deleted', c, attempt, 'ludy_crm.pipeline', humanPipeline);
        // Agent stage inserts into a human non-default or archived pipeline are refused with AGENT_FORBIDDEN.
        expect(
          await attempt(`INSERT INTO ludy_crm.pipeline_stage (org_id, pipeline_id, name, kind, position) VALUES ($1, $2, 'Mới', 'open', 1)`, [orgId, humanPipeline]),
          'default stage into human non-default pipeline',
        ).toMatch(/AGENT_FORBIDDEN|permission denied/);
        expect(
          await attempt(`INSERT INTO ludy_crm.pipeline_stage (org_id, pipeline_id, name, kind, position) VALUES ($1, $2, 'Mới', 'open', 1)`, [orgId, archivedPipeline]),
          'default stage into archived pipeline',
        ).toMatch(/AGENT_FORBIDDEN|permission denied/);
      });

      // Positive first-deal bootstrap on a fresh org (otherOrg has no pipelines yet) inside a rolled-back transaction.
      const gOther = await grant(otherOrg, users.other);
      const cOther = await asApp();
      try {
        await cOther.query('BEGIN');
        await cOther.query(`SELECT ludy_kernel.enter_mcp_company_write_context($1::uuid, $2::uuid, $3::text)`, [otherOrg, gOther, ENGAGE]);
        const freshPipeline = randomUUID();
        await cOther.query(
          `INSERT INTO ludy_crm.pipeline (org_id, id, name, is_default, position) VALUES ($1, $2, 'Quy trình bán hàng', true, 1)`,
          [otherOrg, freshPipeline],
        );
        await cOther.query(
          `INSERT INTO ludy_crm.pipeline_stage (org_id, pipeline_id, name, kind, position) VALUES ($1, $2, 'Mới', 'open', 1)`,
          [otherOrg, freshPipeline],
        );
        const created = await cOther.query<{ name: string; is_default: boolean; position: number }>(
          `SELECT name, is_default, position FROM ludy_crm.pipeline WHERE org_id = $1 AND id = $2`,
          [otherOrg, freshPipeline],
        );
        expect(created.rows).toEqual([{ name: 'Quy trình bán hàng', is_default: true, position: 1 }]);
        await cOther.query('ROLLBACK');
      } finally {
        await cOther.query('ROLLBACK').catch(() => {});
        await cOther.end();
      }

      // Cross-org isolation on ludy_crm.pipeline: orgId's grant cannot see, insert into, update, or delete otherOrg's pipeline.
      await q(`INSERT INTO ludy_crm.pipeline (org_id, id, name, is_default, position) VALUES ($1, $2, 'Org B Pipeline', false, 2)`, [otherOrg, foreignPipeline]);
      await inWrite(g, ENGAGE, async (attempt, c) => {
        expect((await c.query(`SELECT count(*)::int AS n FROM ludy_crm.pipeline WHERE id = $1`, [foreignPipeline])).rows[0]?.n).toBe(0);
        refused(
          'default pipeline inserted into another org',
          await attempt(`INSERT INTO ludy_crm.pipeline (org_id, id, name, is_default, position) VALUES ($1, $2, 'Quy trình bán hàng', true, 1)`, [otherOrg, randomUUID()]),
        );
        expect(await attempt(`UPDATE ludy_crm.pipeline SET name = 'đổi' WHERE org_id = $2 AND id = $1`, [foreignPipeline, otherOrg])).toBe('NO_ROW');
        expect(await attempt(`DELETE FROM ludy_crm.pipeline WHERE org_id = $2 AND id = $1`, [foreignPipeline, otherOrg])).toBe('NO_ROW');
      });
      expect((await q<{ name: string }>(`SELECT name FROM ludy_crm.pipeline WHERE org_id = $1 AND id = $2`, [otherOrg, foreignPipeline])).rows[0]?.name).toBe('Org B Pipeline');
    } finally {
      await q(`DELETE FROM ludy_crm.pipeline WHERE org_id = $1 AND id = $2`, [otherOrg, foreignPipeline]);
      await q(`DELETE FROM ludy_crm.pipeline WHERE org_id = $1 AND id = ANY ($2::uuid[])`, [orgId, [humanPipeline, archivedPipeline]]);
    }
  });

  it('lets the engage context write a draft quote and its lines and mark a next step, and never a sent quote, a number or a step\'s history', async () => {
    const g = await grant(orgId, users.owner);
    await inWrite(g, ENGAGE, async (attempt, c) => {
      const draft = randomUUID();
      expect(await attempt(`INSERT INTO ludy_crm.quote (org_id, id, deal_id, party_id, valid_until, created_by, updated_by) VALUES ($1, $2, $3, $4, '2031-02-01', $5, $5)`, [orgId, draft, s.deal, s.party, users.owner])).toBeNull();
      expect(await attempt(`INSERT INTO ludy_crm.quote_line (org_id, quote_id, line_no, kind, description, unit, quantity, unit_price, discount_percent, vat_rate, amount, vat_amount) VALUES ($1, $2, 1, 'item', 'Dòng', 'cái', 1, 100, 0, '10', 100, 10)`, [orgId, draft])).toBeNull();
      expect(await attempt(`DELETE FROM ludy_crm.quote_line WHERE org_id = $1 AND quote_id = $2`, [orgId, draft])).toBeNull();
      expect(await attempt(`UPDATE ludy_crm.quote SET subtotal = 100, total = 110, vat_amount = 10, remarks = 'ghi chú', version = version + 1, updated_by = $2, updated_at = now() WHERE org_id = $3 AND id = $1`, [s.quoteDraft, users.owner, orgId])).toBeNull();
      refused('a quote made in another\'s name', await attempt(`INSERT INTO ludy_crm.quote (org_id, id, deal_id, party_id, valid_until, created_by, updated_by) VALUES ($1, $2, $3, $4, '2031-02-01', $5, $5)`, [orgId, randomUUID(), s.deal, s.party, users.admin]));
      refused('a numbered quote made', await attempt(`INSERT INTO ludy_crm.quote (org_id, id, deal_id, party_id, valid_until, created_by, updated_by, number) VALUES ($1, $2, $3, $4, '2031-02-01', $5, $5, 'BG-1')`, [orgId, randomUUID(), s.deal, s.party, users.owner]));
      refused('a sent quote made', await attempt(`INSERT INTO ludy_crm.quote (org_id, id, deal_id, party_id, valid_until, created_by, updated_by, status, sent_at, sent_via, number) VALUES ($1, $2, $3, $4, '2031-02-01', $5, $5, 'sent', now(), 'link', 'BG-2')`, [orgId, randomUUID(), s.deal, s.party, users.owner]));
      refused('a draft quote sent', await attempt(`UPDATE ludy_crm.quote SET status = 'sent', sent_at = now(), sent_via = 'link', number = 'BG-3', updated_by = $2 WHERE org_id = $3 AND id = $1`, [s.quoteDraft, users.owner, orgId]));
      refused('a draft quote\'s number', await attempt(`UPDATE ludy_crm.quote SET number = 'BG-4', updated_by = $2 WHERE org_id = $3 AND id = $1`, [s.quoteDraft, users.owner, orgId]));
      refused('a draft quote moved to another deal', await attempt(`UPDATE ludy_crm.quote SET deal_id = '${randomUUID()}', updated_by = $2 WHERE org_id = $3 AND id = $1`, [s.quoteDraft, users.owner, orgId]));
      refused('a sent quote edited', await attempt(`UPDATE ludy_crm.quote SET remarks = 'sửa', updated_by = $2 WHERE org_id = $3 AND id = $1`, [s.quoteSent, users.owner, orgId]));
      await kept('a quote deleted', c, attempt, 'ludy_crm.quote', s.quoteDraft as string);
      refused('a line of a sent quote made', await attempt(`INSERT INTO ludy_crm.quote_line (org_id, quote_id, line_no, kind, description, unit, quantity, unit_price, discount_percent, vat_rate, amount, vat_amount) VALUES ($1, $2, 1, 'item', 'Dòng', 'cái', 1, 100, 0, '10', 100, 10)`, [orgId, s.quoteSent]));
      refused('a line edited', await attempt(`UPDATE ludy_crm.quote_line SET description = 'sửa' WHERE org_id = $1 AND quote_id = $2`, [orgId, s.quoteDraft]));
      // A next step: done in the grantor's own name, or snoozed within 14 days; never raised, reopened, reassigned or made someone else's act.
      refused('a step made', await attempt(`INSERT INTO ludy_crm.deal_next_step (org_id, deal_id, reason, since_on) VALUES ($1, $2, 'no_activity', '2026-10-05')`, [orgId, s.deal]));
      refused('a step done in another\'s name', await attempt(`UPDATE ludy_crm.deal_next_step SET status = 'done', resolved_at = now(), resolved_by = $2 WHERE org_id = $3 AND id = $1`, [s.step, users.admin, orgId]));
      refused('a step snoozed a year', await attempt(`UPDATE ludy_crm.deal_next_step SET snoozed_until = now() + interval '365 days' WHERE org_id = $2 AND id = $1`, [s.step, orgId]));
      refused('a step reassigned', await attempt(`UPDATE ludy_crm.deal_next_step SET assignee_user_id = $2 WHERE org_id = $3 AND id = $1`, [s.step, users.admin, orgId]));
      await kept('a step deleted', c, attempt, 'ludy_crm.deal_next_step', s.step as string);
      expect(await attempt(`UPDATE ludy_crm.deal_next_step SET snoozed_until = now() + interval '7 days' WHERE org_id = $2 AND id = $1`, [s.step, orgId])).toBeNull();
      expect(await attempt(`UPDATE ludy_crm.deal_next_step SET status = 'done', resolved_at = now(), resolved_by = $2, snoozed_until = NULL WHERE org_id = $3 AND id = $1`, [s.step2, users.owner, orgId])).toBeNull();
    });
  });

  it('lets the engage context insert only a quoting-shape GHN shipment row and refuses queued/quoted, non-zero fee, forged author, update, or delete (#8195)', async () => {
    const entityId = randomUUID();
    const quoteAcc = randomUUID();
    const orderId = randomUUID();
    const ghnConn = randomUUID();
    const existingShipment = randomUUID();
    await q(`INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by) VALUES ($1, $2, 'CTY GHN', 'branch', $3)`, [orgId, entityId, users.owner]);
    await q(
      `INSERT INTO ludy_crm.quote (org_id, id, deal_id, party_id, valid_until, created_by, status, number, sent_at, sent_via, issuer_entity_id, subtotal, vat_amount, total)
       VALUES ($1, $2, $3, $4, '2031-02-01', $5, 'accepted', 'BG-GHN-1', now(), 'link', $6, 200000, 0, 200000)`,
      [orgId, quoteAcc, s.deal, s.party, users.owner, entityId],
    );
    await q(
      `INSERT INTO ludy_crm.sales_order (org_id, id, quote_id, deal_id, party_id, issuer_entity_id, number, order_date, buyer_name, subtotal, vat_amount, total, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, 'DH-GHN-1', '2026-12-12', 'Khach GHN', 200000, 0, 200000, $7)`,
      [orgId, orderId, quoteAcc, s.deal, s.party, entityId, users.owner],
    );
    await q(
      `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by)
       VALUES ($1, $2, 'shipping_ghn', 'ghn-1', 'GHN Test', $3)`,
      [orgId, ghnConn, users.owner],
    );
    await q(
      `INSERT INTO ludy_crm.sales_order_shipment (org_id, id, order_id, channel_connection_id, carrier, status, quoted_fee_vnd, weight_grams, recipient_name, recipient_phone, recipient_address, to_district_id, to_ward_code, quoted_at, created_by)
       VALUES ($1, $2, $3, $4, 'ghn', 'quoted', 32500.00, 500, 'Khach', '0901234567', '1 Le Loi', 1450, '20804', now(), $5)`,
      [orgId, existingShipment, orderId, ghnConn, users.owner],
    );
    const g = await grant(orgId, users.owner);
    await inWrite(g, ENGAGE, async (attempt, c) => {
      // Positive: exact quoting-only INSERT shape passes.
      const okId = randomUUID();
      expect(
        await attempt(
          `INSERT INTO ludy_crm.sales_order_shipment (org_id, id, order_id, channel_connection_id, carrier, status, quoted_fee_vnd, cod_amount_vnd, weight_grams, service_type_id, recipient_name, recipient_phone, recipient_address, to_district_id, to_ward_code, created_by)
           VALUES ($1, $2, $3, $4, 'ghn', 'quoting', 0.00, 0.00, 500, 2, 'Khach', '0901234567', '1 Le Loi', 1450, '20804', $5)`,
          [orgId, okId, orderId, ghnConn, users.owner],
        ),
      ).toBeNull();
      // Negative: queued or quoted status, non-zero quoted_fee_vnd, forged created_by, tracking_code, quoted_at, or DEFAULT VALUES are all refused.
      refused(
        'queued shipment insert',
        await attempt(
          `INSERT INTO ludy_crm.sales_order_shipment (org_id, id, order_id, channel_connection_id, carrier, status, quoted_fee_vnd, weight_grams, recipient_name, recipient_phone, recipient_address, to_district_id, to_ward_code, created_by)
           VALUES ($1, $2, $3, $4, 'ghn', 'queued', 0.00, 500, 'Khach', '0901234567', '1 Le Loi', 1450, '20804', $5)`,
          [orgId, randomUUID(), orderId, ghnConn, users.owner],
        ),
      );
      refused(
        'quoted shipment insert with forged fee',
        await attempt(
          `INSERT INTO ludy_crm.sales_order_shipment (org_id, id, order_id, channel_connection_id, carrier, status, quoted_fee_vnd, weight_grams, recipient_name, recipient_phone, recipient_address, to_district_id, to_ward_code, quoted_at, created_by)
           VALUES ($1, $2, $3, $4, 'ghn', 'quoted', 15000.00, 500, 'Khach', '0901234567', '1 Le Loi', 1450, '20804', now(), $5)`,
          [orgId, randomUUID(), orderId, ghnConn, users.owner],
        ),
      );
      refused(
        'quoting shipment with non-zero fee',
        await attempt(
          `INSERT INTO ludy_crm.sales_order_shipment (org_id, id, order_id, channel_connection_id, carrier, status, quoted_fee_vnd, weight_grams, recipient_name, recipient_phone, recipient_address, to_district_id, to_ward_code, created_by)
           VALUES ($1, $2, $3, $4, 'ghn', 'quoting', 15000.00, 500, 'Khach', '0901234567', '1 Le Loi', 1450, '20804', $5)`,
          [orgId, randomUUID(), orderId, ghnConn, users.owner],
        ),
      );
      refused(
        'quoting shipment in another user name',
        await attempt(
          `INSERT INTO ludy_crm.sales_order_shipment (org_id, id, order_id, channel_connection_id, carrier, status, quoted_fee_vnd, weight_grams, recipient_name, recipient_phone, recipient_address, to_district_id, to_ward_code, created_by)
           VALUES ($1, $2, $3, $4, 'ghn', 'quoting', 0.00, 500, 'Khach', '0901234567', '1 Le Loi', 1450, '20804', $5)`,
          [orgId, randomUUID(), orderId, ghnConn, users.admin],
        ),
      );
      refused(
        'quoting shipment with tracking code',
        await attempt(
          `INSERT INTO ludy_crm.sales_order_shipment (org_id, id, order_id, channel_connection_id, carrier, status, quoted_fee_vnd, weight_grams, recipient_name, recipient_phone, recipient_address, to_district_id, to_ward_code, tracking_code, created_by)
           VALUES ($1, $2, $3, $4, 'ghn', 'quoting', 0.00, 500, 'Khach', '0901234567', '1 Le Loi', 1450, '20804', 'FORGED', $5)`,
          [orgId, randomUUID(), orderId, ghnConn, users.owner],
        ),
      );
      refused(
        'quoting shipment with forged cod_collected_vnd',
        await attempt(
          `INSERT INTO ludy_crm.sales_order_shipment (org_id, id, order_id, channel_connection_id, carrier, status, quoted_fee_vnd, cod_collected_vnd, weight_grams, recipient_name, recipient_phone, recipient_address, to_district_id, to_ward_code, created_by)
           VALUES ($1, $2, $3, $4, 'ghn', 'quoting', 0.00, 500000.00, 500, 'Khach', '0901234567', '1 Le Loi', 1450, '20804', $5)`,
          [orgId, randomUUID(), orderId, ghnConn, users.owner],
        ),
      );
      refused(
        'quoting shipment with forged status_history',
        await attempt(
          `INSERT INTO ludy_crm.sales_order_shipment (org_id, id, order_id, channel_connection_id, carrier, status, status_history, quoted_fee_vnd, weight_grams, recipient_name, recipient_phone, recipient_address, to_district_id, to_ward_code, created_by)
           VALUES ($1, $2, $3, $4, 'ghn', 'quoting', '[{"status":"delivered","at":"2026-12-12T00:00:00Z"}]'::jsonb, 0.00, 500, 'Khach', '0901234567', '1 Le Loi', 1450, '20804', $5)`,
          [orgId, randomUUID(), orderId, ghnConn, users.owner],
        ),
      );
      refused(
        'quoting shipment with forged status_at',
        await attempt(
          `INSERT INTO ludy_crm.sales_order_shipment (org_id, id, order_id, channel_connection_id, carrier, status, status_at, quoted_fee_vnd, weight_grams, recipient_name, recipient_phone, recipient_address, to_district_id, to_ward_code, created_by)
           VALUES ($1, $2, $3, $4, 'ghn', 'quoting', now(), 0.00, 500, 'Khach', '0901234567', '1 Le Loi', 1450, '20804', $5)`,
          [orgId, randomUUID(), orderId, ghnConn, users.owner],
        ),
      );
      refused(
        'quoting shipment with forged last_polled_at',
        await attempt(
          `INSERT INTO ludy_crm.sales_order_shipment (org_id, id, order_id, channel_connection_id, carrier, status, last_polled_at, quoted_fee_vnd, weight_grams, recipient_name, recipient_phone, recipient_address, to_district_id, to_ward_code, created_by)
           VALUES ($1, $2, $3, $4, 'ghn', 'quoting', now(), 0.00, 500, 'Khach', '0901234567', '1 Le Loi', 1450, '20804', $5)`,
          [orgId, randomUUID(), orderId, ghnConn, users.owner],
        ),
      );
      refused(
        'quoting shipment with forged next_poll_after',
        await attempt(
          `INSERT INTO ludy_crm.sales_order_shipment (org_id, id, order_id, channel_connection_id, carrier, status, next_poll_after, quoted_fee_vnd, weight_grams, recipient_name, recipient_phone, recipient_address, to_district_id, to_ward_code, created_by)
           VALUES ($1, $2, $3, $4, 'ghn', 'quoting', now() + interval '1 hour', 0.00, 500, 'Khach', '0901234567', '1 Le Loi', 1450, '20804', $5)`,
          [orgId, randomUUID(), orderId, ghnConn, users.owner],
        ),
      );
      refused(
        'quoting shipment with forged poll_backoff_count',
        await attempt(
          `INSERT INTO ludy_crm.sales_order_shipment (org_id, id, order_id, channel_connection_id, carrier, status, poll_backoff_count, quoted_fee_vnd, weight_grams, recipient_name, recipient_phone, recipient_address, to_district_id, to_ward_code, created_by)
           VALUES ($1, $2, $3, $4, 'ghn', 'quoting', 3, 0.00, 500, 'Khach', '0901234567', '1 Le Loi', 1450, '20804', $5)`,
          [orgId, randomUUID(), orderId, ghnConn, users.owner],
        ),
      );
      refused(
        'quoting shipment with forged queued_at',
        await attempt(
          `INSERT INTO ludy_crm.sales_order_shipment (org_id, id, order_id, channel_connection_id, carrier, status, queued_at, quoted_fee_vnd, weight_grams, recipient_name, recipient_phone, recipient_address, to_district_id, to_ward_code, created_by)
           VALUES ($1, $2, $3, $4, 'ghn', 'quoting', now(), 0.00, 500, 'Khach', '0901234567', '1 Le Loi', 1450, '20804', $5)`,
          [orgId, randomUUID(), orderId, ghnConn, users.owner],
        ),
      );
      refused(
        'quoting shipment with forged claimed_at',
        await attempt(
          `INSERT INTO ludy_crm.sales_order_shipment (org_id, id, order_id, channel_connection_id, carrier, status, claimed_at, quoted_fee_vnd, weight_grams, recipient_name, recipient_phone, recipient_address, to_district_id, to_ward_code, created_by)
           VALUES ($1, $2, $3, $4, 'ghn', 'quoting', now(), 0.00, 500, 'Khach', '0901234567', '1 Le Loi', 1450, '20804', $5)`,
          [orgId, randomUUID(), orderId, ghnConn, users.owner],
        ),
      );
      refused('shipment default values', await attempt(`INSERT INTO ludy_crm.sales_order_shipment DEFAULT VALUES`));
      refused('shipment update', await attempt(`UPDATE ludy_crm.sales_order_shipment SET quoted_fee_vnd = 1.00 WHERE org_id = $2 AND id = $1`, [existingShipment, orgId]));
      refused('shipment status update', await attempt(`UPDATE ludy_crm.sales_order_shipment SET status = 'queued' WHERE org_id = $2 AND id = $1`, [existingShipment, orgId]));
      await kept('a shipment deleted', c, attempt, 'ludy_crm.sales_order_shipment', existingShipment);
    });
  });

  it('lets ludy.engage.write update ludy_crm.booking only for ended no_show mark/undo (<=24h) or manual deal link, never INSERT/DELETE or other columns (#8185)', async () => {
    const etId = randomUUID();
    const evEnded = randomUUID();
    const evFuture = randomUUID();
    const evCancelled = randomUUID();
    const evExpiredUndo = randomUUID();
    const bEnded = randomUUID();
    const bFuture = randomUUID();
    const bCancelled = randomUUID();
    const bExpiredUndo = randomUUID();
    await q(
      `INSERT INTO ludy_crm.event_type (org_id, id, slug, title, duration_min, host_user_id, created_by)
       VALUES ($1, $2, $3, 'Tư vấn thử', 30, $4, $4)`,
      [orgId, etId, `et-${etId.slice(0, 8)}`, users.owner],
    );
    await q(
      `INSERT INTO ludy_kernel.calendar_event (org_id, id, user_id, starts_at, ends_at, time_zone, kind, created_by)
       VALUES ($1, $2, $6, now() - interval '2 hours', now() - interval '1 hour', 'Asia/Ho_Chi_Minh', 'booking', $6),
              ($1, $3, $6, now() + interval '2 hours', now() + interval '3 hours', 'Asia/Ho_Chi_Minh', 'booking', $6),
              ($1, $4, $6, now() - interval '4 hours', now() - interval '3 hours', 'Asia/Ho_Chi_Minh', 'booking', $6),
              ($1, $5, $6, now() - interval '48 hours', now() - interval '47 hours', 'Asia/Ho_Chi_Minh', 'booking', $6)`,
      [orgId, evEnded, evFuture, evCancelled, evExpiredUndo, users.owner],
    );
    await q(
      `INSERT INTO ludy_crm.booking (org_id, id, event_type_id, calendar_event_id, starts_at, ends_at, status, cancelled_at, visitor_name, email, time_zone)
       VALUES ($1, $2, $5, $6, now() - interval '2 hours', now() - interval '1 hour', 'confirmed', NULL, 'Khách 1', 'k1@example.test', 'Asia/Ho_Chi_Minh'),
              ($1, $3, $5, $7, now() + interval '2 hours', now() + interval '3 hours', 'confirmed', NULL, 'Khách 2', 'k2@example.test', 'Asia/Ho_Chi_Minh'),
              ($1, $4, $5, $8, now() - interval '4 hours', now() - interval '3 hours', 'cancelled', now() - interval '5 hours', 'Khách 3', 'k3@example.test', 'Asia/Ho_Chi_Minh')`,
      [orgId, bEnded, bFuture, bCancelled, etId, evEnded, evFuture, evCancelled],
    );
    await q(
      `INSERT INTO ludy_crm.booking (org_id, id, event_type_id, calendar_event_id, starts_at, ends_at, status, visitor_name, email, time_zone)
       VALUES ($1, $2, $3, $4, now() - interval '48 hours', now() - interval '47 hours', 'confirmed', 'Khách 4', 'k4@example.test', 'Asia/Ho_Chi_Minh')`,
      [orgId, bExpiredUndo, etId, evExpiredUndo],
    );
    await q(
      `UPDATE ludy_crm.booking SET status = 'no_show', no_show_at = now() - interval '25 hours', no_show_by = $3 WHERE org_id = $1 AND id = $2`,
      [orgId, bExpiredUndo, users.owner],
    );
    const g = await grant(orgId, users.owner);
    await inWrite(g, ENGAGE, async (attempt, c) => {
      // Positive: mark ended confirmed booking no_show in grantor's name, undo within 24h, and link a deal manually.
      expect(await attempt(`UPDATE ludy_crm.booking SET status = 'no_show', no_show_at = now(), no_show_by = $3 WHERE org_id = $1 AND id = $2`, [orgId, bEnded, users.owner])).toBeNull();
      expect(await attempt(`UPDATE ludy_crm.booking SET status = 'confirmed', no_show_at = NULL, no_show_by = NULL WHERE org_id = $1 AND id = $2`, [orgId, bEnded])).toBeNull();
      expect(await attempt(`UPDATE ludy_crm.booking SET deal_id = $3, deal_link_source = 'manual' WHERE org_id = $1 AND id = $2`, [orgId, bEnded, s.deal])).toBeNull();

      // Negative: INSERT and DELETE are refused.
      refused('booking insert', await attempt(`INSERT INTO ludy_crm.booking (org_id, id, event_type_id, starts_at, ends_at, status, time_zone) VALUES ($1, $2, $3, now(), now() + interval '30 minutes', 'pending', 'Asia/Ho_Chi_Minh')`, [orgId, randomUUID(), etId]));
      refused('booking default values', await attempt(`INSERT INTO ludy_crm.booking DEFAULT VALUES`));
      await kept('booking deleted', c, attempt, 'ludy_crm.booking', bEnded);

      // Negative: future booking, cancelled booking, forged grantor, expired undo (>24h).
      refused('future booking no_show', await attempt(`UPDATE ludy_crm.booking SET status = 'no_show', no_show_at = now(), no_show_by = $3 WHERE org_id = $1 AND id = $2`, [orgId, bFuture, users.owner]));
      refused('cancelled booking no_show', await attempt(`UPDATE ludy_crm.booking SET status = 'no_show', no_show_at = now(), no_show_by = $3 WHERE org_id = $1 AND id = $2`, [orgId, bCancelled, users.owner]));
      refused('no_show with forged no_show_by', await attempt(`UPDATE ludy_crm.booking SET status = 'no_show', no_show_at = now(), no_show_by = $3 WHERE org_id = $1 AND id = $2`, [orgId, bEnded, users.admin]));
      refused('undo no_show after 24h', await attempt(`UPDATE ludy_crm.booking SET status = 'confirmed', no_show_at = NULL, no_show_by = NULL WHERE org_id = $1 AND id = $2`, [orgId, bExpiredUndo]));

      // Negative: unlink deal, page deal_link_source, or modifying guest/time/rebook/cancelled columns.
      refused('unlink deal', await attempt(`UPDATE ludy_crm.booking SET deal_id = NULL, deal_link_source = NULL WHERE org_id = $1 AND id = $2`, [orgId, bEnded]));
      refused('deal link with page source', await attempt(`UPDATE ludy_crm.booking SET deal_id = $3, deal_link_source = 'page' WHERE org_id = $1 AND id = $2`, [orgId, bEnded, s.deal2]));
      refused('change booking visitor_name', await attempt(`UPDATE ludy_crm.booking SET visitor_name = 'Forged' WHERE org_id = $1 AND id = $2`, [orgId, bEnded]));
      refused('change booking email', await attempt(`UPDATE ludy_crm.booking SET email = 'forged@example.test' WHERE org_id = $1 AND id = $2`, [orgId, bEnded]));
      refused('change booking rebook_invited_at', await attempt(`UPDATE ludy_crm.booking SET rebook_invited_at = now(), rebook_invited_by = $3 WHERE org_id = $1 AND id = $2`, [orgId, bEnded, users.owner]));
      refused('cancel booking via mcp_engage_write', await attempt(`UPDATE ludy_crm.booking SET status = 'cancelled', cancelled_at = now() WHERE org_id = $1 AND id = $2`, [orgId, bFuture]));
    });
  });

  it('lets the engage context stage only pending tainted sales Dy action bundles with stamped ai_grant_id and refuses builtin/non-pending/applied/update/delete/cross-org (#9313)', async () => {
    const g = await grant(orgId, users.owner);
    const systemBundleId = randomUUID();
    const mcpBundleId = randomUUID();
    const sourceId = randomUUID();
    const validItems = JSON.stringify({
      dealNote: { summary: 'Khách hỏi giá triển khai', nextStep: 'Gửi báo giá', dueOn: '2030-01-10' },
      replyDraft: null,
      proposedTask: null,
    });
    await q(
      `INSERT INTO ludy_crm.dy_action_bundle (
         org_id, id, deal_id, party_id, conversation_id, source_kind, source_id, source_occurred_at,
         idempotency_key, origin, coworker, tainted, status, items, expires_at
       ) VALUES ($1, $2, $3, $4, NULL, 'meeting_published', $5, now(), $6, 'builtin', 'sales', true, 'pending', $7::jsonb, now() + interval '7 days')`,
      [orgId, systemBundleId, s.deal, s.party, sourceId, `sys-${systemBundleId}`, validItems],
    );

    await inWrite(g, ENGAGE, async (attempt, c) => {
      // Positive: pending tainted sales origin='mcp' row inserts cleanly and guard stamps forged ai_grant_id to active grant g.
      const forgedGrant = randomUUID();
      expect(
        await attempt(
          `INSERT INTO ludy_crm.dy_action_bundle (
             org_id, id, deal_id, party_id, conversation_id, source_kind, source_id, source_occurred_at,
             idempotency_key, origin, coworker, tainted, ai_grant_id, status, items, expires_at
           ) VALUES ($1, $2, $3, $4, $5, 'deal_inbound', $6, now(), $7, 'mcp', 'sales', true, $8, 'pending', $9::jsonb, now() + interval '7 days')`,
          [orgId, mcpBundleId, s.deal, s.party, s.conv, sourceId, `mcp-${mcpBundleId}`, forgedGrant, validItems],
        ),
      ).toBeNull();
      const stamped = (await c.query<{ ai_grant_id: string }>(`SELECT ai_grant_id FROM ludy_crm.dy_action_bundle WHERE org_id = $1 AND id = $2`, [orgId, mcpBundleId])).rows[0];
      expect(stamped?.ai_grant_id).toBe(g);

      // Negative inserts: builtin origin, untainted, applied/dismissed status, non-empty applied_items, edited_before_approve=true, decided_by set, DEFAULT VALUES, cross-org.
      refused(
        'dy_action_bundle builtin origin from mcp',
        await attempt(
          `INSERT INTO ludy_crm.dy_action_bundle (org_id, id, deal_id, party_id, source_kind, source_id, source_occurred_at, origin, coworker, tainted, status, items, expires_at)
           VALUES ($1, $2, $3, $4, 'meeting_published', $5, now(), 'builtin', 'sales', true, 'pending', $6::jsonb, now() + interval '7 days')`,
          [orgId, randomUUID(), s.deal, s.party, sourceId, validItems],
        ),
      );
      refused(
        'dy_action_bundle untainted mcp insert',
        await attempt(
          `INSERT INTO ludy_crm.dy_action_bundle (org_id, id, deal_id, party_id, source_kind, source_id, source_occurred_at, origin, coworker, tainted, status, items, expires_at)
           VALUES ($1, $2, $3, $4, 'meeting_published', $5, now(), 'mcp', 'sales', false, 'pending', $6::jsonb, now() + interval '7 days')`,
          [orgId, randomUUID(), s.deal, s.party, sourceId, validItems],
        ),
      );
      refused(
        'dy_action_bundle non-pending applied insert',
        await attempt(
          `INSERT INTO ludy_crm.dy_action_bundle (org_id, id, deal_id, party_id, source_kind, source_id, source_occurred_at, origin, coworker, tainted, status, applied_items, decided_by, decided_at, items, expires_at)
           VALUES ($1, $2, $3, $4, 'meeting_published', $5, now(), 'mcp', 'sales', true, 'applied', ARRAY['deal_note']::text[], $6, now(), $7::jsonb, now() + interval '7 days')`,
          [orgId, randomUUID(), s.deal, s.party, sourceId, users.owner, validItems],
        ),
      );
      refused(
        'dy_action_bundle edited_before_approve=true on insert',
        await attempt(
          `INSERT INTO ludy_crm.dy_action_bundle (org_id, id, deal_id, party_id, source_kind, source_id, source_occurred_at, origin, coworker, tainted, status, edited_before_approve, items, expires_at)
           VALUES ($1, $2, $3, $4, 'meeting_published', $5, now(), 'mcp', 'sales', true, 'pending', true, $6::jsonb, now() + interval '7 days')`,
          [orgId, randomUUID(), s.deal, s.party, sourceId, validItems],
        ),
      );
      refused('dy_action_bundle DEFAULT VALUES', await attempt(`INSERT INTO ludy_crm.dy_action_bundle DEFAULT VALUES`));
      refused(
        'dy_action_bundle cross-org insert',
        await attempt(
          `INSERT INTO ludy_crm.dy_action_bundle (org_id, id, deal_id, party_id, source_kind, source_id, source_occurred_at, origin, coworker, tainted, status, items, expires_at)
           VALUES ($1, $2, $3, $4, 'meeting_published', $5, now(), 'mcp', 'sales', true, 'pending', $6::jsonb, now() + interval '7 days')`,
          [otherOrg, randomUUID(), s.deal, s.party, sourceId, validItems],
        ),
      );

      // Negative updates & deletes: sealed MCP write context cannot approve, dismiss, edit, or delete bundles.
      refused(
        'dy_action_bundle approve from mcp',
        await attempt(`UPDATE ludy_crm.dy_action_bundle SET status = 'applied', applied_items = ARRAY['deal_note']::text[], decided_by = $2, decided_at = now() WHERE org_id = $3 AND id = $1`, [systemBundleId, users.owner, orgId]),
      );
      refused(
        'dy_action_bundle dismiss from mcp',
        await attempt(`UPDATE ludy_crm.dy_action_bundle SET status = 'dismissed', decided_by = $2, decided_at = now() WHERE org_id = $3 AND id = $1`, [mcpBundleId, users.owner, orgId]),
      );
      await kept('dy_action_bundle delete from mcp', c, attempt, 'ludy_crm.dy_action_bundle', systemBundleId);
    });
  });

  it('lets the engage context insert append-only deal_stage_history in the grantor name and refuses forged changed_by, NULL keys, cross-org, update, and delete (#9188)', async () => {
    const g = await grant(orgId, users.owner);
    const seedId = randomUUID();
    const mcpHistId = randomUUID();
    await q(
      `INSERT INTO ludy_crm.deal_stage_history (org_id, id, deal_id, from_stage_id, to_stage_id, changed_by)
       VALUES ($1, $2, $3, NULL, $4, $5)`,
      [orgId, seedId, s.deal, s.stageOpen, users.owner],
    );

    await inWrite(g, ENGAGE, async (attempt, c) => {
      // Positive: append-only INSERT with changed_by = grantor and valid same-org deal + stage.
      expect(
        await attempt(
          `INSERT INTO ludy_crm.deal_stage_history (org_id, id, deal_id, from_stage_id, to_stage_id, changed_by)
           VALUES ($1, $2, $3, NULL, $4, $5)`,
          [orgId, mcpHistId, s.deal, s.stageOpen, users.owner],
        ),
      ).toBeNull();

      // Negative inserts: forged changed_by, DEFAULT VALUES (NULL deal_id / to_stage_id), cross-org insert.
      refused(
        'deal_stage_history forged changed_by',
        await attempt(
          `INSERT INTO ludy_crm.deal_stage_history (org_id, id, deal_id, from_stage_id, to_stage_id, changed_by)
           VALUES ($1, $2, $3, NULL, $4, $5)`,
          [orgId, randomUUID(), s.deal, s.stageOpen, users.admin],
        ),
      );
      refused('deal_stage_history DEFAULT VALUES', await attempt(`INSERT INTO ludy_crm.deal_stage_history DEFAULT VALUES`));
      refused(
        'deal_stage_history cross-org insert',
        await attempt(
          `INSERT INTO ludy_crm.deal_stage_history (org_id, id, deal_id, from_stage_id, to_stage_id, changed_by)
           VALUES ($1, $2, $3, NULL, $4, $5)`,
          [otherOrg, randomUUID(), s.deal, s.stageOpen, users.owner],
        ),
      );

      // Negative updates & deletes: append-only table revokes UPDATE/DELETE and mcp_write_row_ok refuses both.
      refused(
        'deal_stage_history update from mcp',
        await attempt(`UPDATE ludy_crm.deal_stage_history SET to_stage_id = $3 WHERE org_id = $1 AND id = $2`, [orgId, seedId, s.stageOpen]),
      );
      await kept('deal_stage_history delete from mcp', c, attempt, 'ludy_crm.deal_stage_history', seedId);
    });
  });

  it('lets the ads context save a new AI draft of the grantor and edit no draft, and nothing else', async () => {
    const g = await grant(orgId, users.owner);
    await inWrite(g, ADS, async (attempt, c) => {
      expect(await attempt(`INSERT INTO ludy_ads.ad_campaign_draft (org_id, id, ad_account_id, name, objective, created_by, origin, ai_fields) VALUES ($1, $2, $3, 'AI mới', 'traffic', $4, 'ai', ARRAY['name'])`, [orgId, randomUUID(), s.account, users.owner])).toBeNull();
      refused('a human draft made', await attempt(`INSERT INTO ludy_ads.ad_campaign_draft (org_id, id, ad_account_id, name, objective, created_by) VALUES ($1, $2, $3, 'Người', 'traffic', $4)`, [orgId, randomUUID(), s.account, users.owner]));
      refused('an AI draft in another\'s name', await attempt(`INSERT INTO ludy_ads.ad_campaign_draft (org_id, id, ad_account_id, name, objective, created_by, origin) VALUES ($1, $2, $3, 'Giả', 'traffic', $4, 'ai')`, [orgId, randomUUID(), s.account, users.admin]));
      refused('an approved draft made', await attempt(`INSERT INTO ludy_ads.ad_campaign_draft (org_id, id, ad_account_id, name, objective, created_by, origin, status) VALUES ($1, $2, $3, 'Duyệt', 'traffic', $4, 'ai', 'approved')`, [orgId, randomUUID(), s.account, users.owner]));
      // It edits no draft: not a person's, not an AI one (its own included), whatever the column.
      for (const [label, id] of [['a person\'s draft', s.humanDraft], ['an AI draft', s.aiDraft]] as const) {
        refused(`${label} renamed`, await attempt(`UPDATE ludy_ads.ad_campaign_draft SET name = 'sửa' WHERE org_id = $2 AND id = $1`, [id, orgId]));
        refused(`${label} budget changed`, await attempt(`UPDATE ludy_ads.ad_campaign_draft SET daily_budget = 1 WHERE org_id = $2 AND id = $1`, [id, orgId]));
        refused(`${label} turned human`, await attempt(`UPDATE ludy_ads.ad_campaign_draft SET origin = 'human' WHERE org_id = $2 AND id = $1`, [id, orgId]));
        refused(`${label} discarded`, await attempt(`UPDATE ludy_ads.ad_campaign_draft SET status = 'discarded' WHERE org_id = $2 AND id = $1`, [id, orgId]));
        refused(`${label} approved`, await attempt(`UPDATE ludy_ads.ad_campaign_draft SET status = 'approved' WHERE org_id = $2 AND id = $1`, [id, orgId]));
      }
      await kept('a draft deleted', c, attempt, 'ludy_ads.ad_campaign_draft', s.aiDraft as string);
      // The ads context writes nothing of Hộp thư or the CRM, and the engage context nothing of ads.
      refused('a note from the ads context', await attempt(`INSERT INTO ludy_kernel.conversation_note (org_id, id, conversation_id, author_user_id, body) VALUES ($1, $2, $3, $4, 'x')`, [orgId, randomUUID(), s.conv, users.owner]));
      refused('a deal from the ads context', await attempt(`INSERT INTO ludy_crm.deal (org_id, id, party_id, title, amount, stage_id, sort_key, created_by, updated_by) VALUES ($1, $2, $3, 'x', 5, $4, 'z', $5, $5)`, [orgId, randomUUID(), s.party, s.stageOpen, users.owner]));
    });
    await inWrite(await grant(orgId, users.owner), ENGAGE, async (attempt) => {
      refused('an ads draft from the engage context', await attempt(`INSERT INTO ludy_ads.ad_campaign_draft (org_id, id, ad_account_id, name, objective, created_by, origin) VALUES ($1, $2, $3, 'x', 'traffic', $4, 'ai')`, [orgId, randomUUID(), s.account, users.owner]));
    });
  });

  it('lets ludy.engage.write insert only pending tainted mcp_external proposals into ludy_crm.enrichment_external_proposal, never UPDATE/DELETE/forge status (#9548)', async () => {
    const existingId = randomUUID();
    await q(
      `INSERT INTO ludy_crm.enrichment_external_proposal
         (org_id, id, party_id, connector_id, source, source_label, field, proposed_value, tainted, actor_origin, ai_grant_id, status, created_by)
       VALUES ($1, $2, $3, NULL, 'byo_connector', 'BYO Connector', 'website', 'https://existing.example.test', true, 'user', NULL, 'pending', $4)`,
      [orgId, existingId, s.party, users.owner],
    );
    try {
      const g = await grant(orgId, users.owner);
      await inWrite(g, ENGAGE, async (attempt, c) => {
        const readRows = (await c.query(`SELECT count(*)::int AS n FROM ludy_crm.enrichment_external_proposal WHERE org_id = $1`, [orgId])).rows[0]?.n as number;
        expect(readRows, 'mcp_engage_write reads zero PII rows from enrichment_external_proposal').toBe(0);

        expect(
          await attempt(
            `INSERT INTO ludy_crm.enrichment_external_proposal
               (org_id, id, party_id, connector_id, source, source_label, field, proposed_value, tainted, actor_origin, ai_grant_id, status, created_by)
             VALUES ($1, $2, $3, NULL, 'mcp_external', 'External AI Directory', 'job_title', 'Director', true, 'mcp', $4, 'pending', $5)`,
            [orgId, randomUUID(), s.party, g, users.owner],
          ),
        ).toBeNull();

        refused(
          'forged actor_origin = user',
          await attempt(
            `INSERT INTO ludy_crm.enrichment_external_proposal
               (org_id, id, party_id, connector_id, source, source_label, field, proposed_value, tainted, actor_origin, ai_grant_id, status, created_by)
             VALUES ($1, $2, $3, NULL, 'mcp_external', 'External AI Directory', 'job_title', 'Director', true, 'user', $4, 'pending', $5)`,
            [orgId, randomUUID(), s.party, g, users.owner],
          ),
        );
        refused(
          'forged tainted = false',
          await attempt(
            `INSERT INTO ludy_crm.enrichment_external_proposal
               (org_id, id, party_id, connector_id, source, source_label, field, proposed_value, tainted, actor_origin, ai_grant_id, status, created_by)
             VALUES ($1, $2, $3, NULL, 'mcp_external', 'External AI Directory', 'job_title', 'Director', false, 'mcp', $4, 'pending', $5)`,
            [orgId, randomUUID(), s.party, g, users.owner],
          ),
        );
        refused(
          'forged source = byo_connector',
          await attempt(
            `INSERT INTO ludy_crm.enrichment_external_proposal
               (org_id, id, party_id, connector_id, source, source_label, field, proposed_value, tainted, actor_origin, ai_grant_id, status, created_by)
             VALUES ($1, $2, $3, NULL, 'byo_connector', 'External AI Directory', 'job_title', 'Director', true, 'mcp', $4, 'pending', $5)`,
            [orgId, randomUUID(), s.party, g, users.owner],
          ),
        );
        refused(
          'forged status = applied',
          await attempt(
            `INSERT INTO ludy_crm.enrichment_external_proposal
               (org_id, id, party_id, connector_id, source, source_label, field, proposed_value, tainted, actor_origin, ai_grant_id, status, created_by)
             VALUES ($1, $2, $3, NULL, 'mcp_external', 'External AI Directory', 'job_title', 'Director', true, 'mcp', $4, 'applied', $5)`,
            [orgId, randomUUID(), s.party, g, users.owner],
          ),
        );
        refused(
          'forged non-grantor created_by',
          await attempt(
            `INSERT INTO ludy_crm.enrichment_external_proposal
               (org_id, id, party_id, connector_id, source, source_label, field, proposed_value, tainted, actor_origin, ai_grant_id, status, created_by)
             VALUES ($1, $2, $3, NULL, 'mcp_external', 'External AI Directory', 'job_title', 'Director', true, 'mcp', $4, 'pending', $5)`,
            [orgId, randomUUID(), s.party, g, users.admin],
          ),
        );
        refused(
          'forged ai_grant_id',
          await attempt(
            `INSERT INTO ludy_crm.enrichment_external_proposal
               (org_id, id, party_id, connector_id, source, source_label, field, proposed_value, tainted, actor_origin, ai_grant_id, status, created_by)
             VALUES ($1, $2, $3, NULL, 'mcp_external', 'External AI Directory', 'job_title', 'Director', true, 'mcp', $4, 'pending', $5)`,
            [orgId, randomUUID(), s.party, randomUUID(), users.owner],
          ),
        );
        refused(
          'forged non-null connector_id',
          await attempt(
            `INSERT INTO ludy_crm.enrichment_external_proposal
               (org_id, id, party_id, connector_id, source, source_label, field, proposed_value, tainted, actor_origin, ai_grant_id, status, created_by)
             VALUES ($1, $2, $3, $6, 'mcp_external', 'External AI Directory', 'job_title', 'Director', true, 'mcp', $4, 'pending', $5)`,
            [orgId, randomUUID(), s.party, g, users.owner, randomUUID()],
          ),
        );
        refused(
          'forged decided_at',
          await attempt(
            `INSERT INTO ludy_crm.enrichment_external_proposal
               (org_id, id, party_id, connector_id, source, source_label, field, proposed_value, tainted, actor_origin, ai_grant_id, status, decided_at, created_by)
             VALUES ($1, $2, $3, NULL, 'mcp_external', 'External AI Directory', 'job_title', 'Director', true, 'mcp', $4, 'pending', now(), $5)`,
            [orgId, randomUUID(), s.party, g, users.owner],
          ),
        );
        refused('enrichment_external_proposal default values', await attempt(`INSERT INTO ludy_crm.enrichment_external_proposal DEFAULT VALUES`));
        refused(
          'enrichment_external_proposal update status',
          await attempt(`UPDATE ludy_crm.enrichment_external_proposal SET status = 'applied', decided_by = $3, decided_at = now() WHERE org_id = $1 AND id = $2`, [orgId, existingId, users.owner]),
        );
        refused(
          'enrichment_external_proposal update proposed_value',
          await attempt(`UPDATE ludy_crm.enrichment_external_proposal SET proposed_value = 'forged' WHERE org_id = $1 AND id = $2`, [orgId, existingId]),
        );
        refused(
          'enrichment_external_proposal delete',
          await attempt(`DELETE FROM ludy_crm.enrichment_external_proposal WHERE org_id = $1 AND id = $2`, [orgId, existingId]),
        );
      });
      const stillThere = (await q<{ status: string }>(`SELECT status FROM ludy_crm.enrichment_external_proposal WHERE org_id = $1 AND id = $2`, [orgId, existingId])).rows;
      expect(stillThere).toEqual([{ status: 'pending' }]);
    } finally {
      await q(`DELETE FROM ludy_crm.enrichment_external_proposal WHERE org_id = $1 AND id = $2`, [orgId, existingId]);
    }
  });

  it('lets ludy.engage.write insert only open tainted mcp_external items into ludy_social.listening_item, never UPDATE/DELETE/forge status (#9894)', async () => {
    const exists = (await q<{ ok: boolean }>(`SELECT pg_catalog.to_regclass('ludy_social.listening_item') IS NOT NULL AS ok`)).rows[0]?.ok === true;
    expect(exists).toBe(true);
    const existingId = randomUUID();
    await q(
      `INSERT INTO ludy_social.listening_item
         (org_id, id, source_id, ingest_channel, source_label, external_id, platform, item_kind, body, published_at, sentiment, tainted, actor_origin, ai_grant_id, status, created_by)
       VALUES ($1, $2, NULL, 'manual', 'Manual Listening Entry', $3, 'web', 'mention', 'Existing mention', '2026-12-18T00:00:00Z', 'unclassified', true, 'user', NULL, 'open', $4)`,
      [orgId, existingId, `existing-${existingId}`, users.owner],
    );
    try {
      const g = await grant(orgId, users.owner);
      await inWrite(g, ENGAGE, async (attempt, c) => {
        const readRows = (await c.query(`SELECT count(*)::int AS n FROM ludy_social.listening_item WHERE org_id = $1`, [orgId])).rows[0]?.n as number;
        expect(readRows, 'mcp_engage_write reads zero rows from listening_item').toBe(0);

        expect(
          await attempt(
            `INSERT INTO ludy_social.listening_item
               (org_id, id, source_id, ingest_channel, source_label, external_id, platform, item_kind, body, published_at, sentiment, tainted, actor_origin, ai_grant_id, status, created_by)
             VALUES ($1, $2, NULL, 'mcp_external', 'External Listening Tool', $3, 'google_reviews', 'review', 'Customer review text', '2026-12-18T01:00:00Z', 'unclassified', true, 'mcp', $4, 'open', $5)`,
            [orgId, randomUUID(), `mcp-${randomUUID()}`, g, users.owner],
          ),
        ).toBeNull();

        refused(
          'forged actor_origin = user',
          await attempt(
            `INSERT INTO ludy_social.listening_item
               (org_id, id, source_id, ingest_channel, source_label, external_id, platform, item_kind, body, published_at, sentiment, tainted, actor_origin, ai_grant_id, status, created_by)
             VALUES ($1, $2, NULL, 'mcp_external', 'External Listening Tool', $3, 'google_reviews', 'review', 'Forged origin', '2026-12-18T01:00:00Z', 'unclassified', true, 'user', $4, 'open', $5)`,
            [orgId, randomUUID(), `mcp-${randomUUID()}`, g, users.owner],
          ),
        );
        refused(
          'forged tainted = false',
          await attempt(
            `INSERT INTO ludy_social.listening_item
               (org_id, id, source_id, ingest_channel, source_label, external_id, platform, item_kind, body, published_at, sentiment, tainted, actor_origin, ai_grant_id, status, created_by)
             VALUES ($1, $2, NULL, 'mcp_external', 'External Listening Tool', $3, 'google_reviews', 'review', 'Untainted', '2026-12-18T01:00:00Z', 'unclassified', false, 'mcp', $4, 'open', $5)`,
            [orgId, randomUUID(), `mcp-${randomUUID()}`, g, users.owner],
          ),
        );
        refused(
          'forged ingest_channel = webhook',
          await attempt(
            `INSERT INTO ludy_social.listening_item
               (org_id, id, source_id, ingest_channel, source_label, external_id, platform, item_kind, body, published_at, sentiment, tainted, actor_origin, ai_grant_id, status, created_by)
             VALUES ($1, $2, NULL, 'webhook', 'External Listening Tool', $3, 'google_reviews', 'review', 'Forged channel', '2026-12-18T01:00:00Z', 'unclassified', true, 'mcp', $4, 'open', $5)`,
            [orgId, randomUUID(), `mcp-${randomUUID()}`, g, users.owner],
          ),
        );
        refused(
          'forged status = dismissed',
          await attempt(
            `INSERT INTO ludy_social.listening_item
               (org_id, id, source_id, ingest_channel, source_label, external_id, platform, item_kind, body, published_at, sentiment, tainted, actor_origin, ai_grant_id, status, created_by)
             VALUES ($1, $2, NULL, 'mcp_external', 'External Listening Tool', $3, 'google_reviews', 'review', 'Forged status', '2026-12-18T01:00:00Z', 'unclassified', true, 'mcp', $4, 'dismissed', $5)`,
            [orgId, randomUUID(), `mcp-${randomUUID()}`, g, users.owner],
          ),
        );
        refused(
          'forged non-grantor created_by',
          await attempt(
            `INSERT INTO ludy_social.listening_item
               (org_id, id, source_id, ingest_channel, source_label, external_id, platform, item_kind, body, published_at, sentiment, tainted, actor_origin, ai_grant_id, status, created_by)
             VALUES ($1, $2, NULL, 'mcp_external', 'External Listening Tool', $3, 'google_reviews', 'review', 'Forged grantor', '2026-12-18T01:00:00Z', 'unclassified', true, 'mcp', $4, 'open', $5)`,
            [orgId, randomUUID(), `mcp-${randomUUID()}`, g, users.admin],
          ),
        );
        refused(
          'forged ai_grant_id',
          await attempt(
            `INSERT INTO ludy_social.listening_item
               (org_id, id, source_id, ingest_channel, source_label, external_id, platform, item_kind, body, published_at, sentiment, tainted, actor_origin, ai_grant_id, status, created_by)
             VALUES ($1, $2, NULL, 'mcp_external', 'External Listening Tool', $3, 'google_reviews', 'review', 'Forged grant', '2026-12-18T01:00:00Z', 'unclassified', true, 'mcp', $4, 'open', $5)`,
            [orgId, randomUUID(), `mcp-${randomUUID()}`, randomUUID(), users.owner],
          ),
        );
        refused(
          'forged non-null source_id',
          await attempt(
            `INSERT INTO ludy_social.listening_item
               (org_id, id, source_id, ingest_channel, source_label, external_id, platform, item_kind, body, published_at, sentiment, tainted, actor_origin, ai_grant_id, status, created_by)
             VALUES ($1, $2, $6, 'mcp_external', 'External Listening Tool', $3, 'google_reviews', 'review', 'Forged source_id', '2026-12-18T01:00:00Z', 'unclassified', true, 'mcp', $4, 'open', $5)`,
            [orgId, randomUUID(), `mcp-${randomUUID()}`, g, users.owner, randomUUID()],
          ),
        );
        refused(
          'forged decided_at',
          await attempt(
            `INSERT INTO ludy_social.listening_item
               (org_id, id, source_id, ingest_channel, source_label, external_id, platform, item_kind, body, published_at, sentiment, tainted, actor_origin, ai_grant_id, status, decided_at, created_by)
             VALUES ($1, $2, NULL, 'mcp_external', 'External Listening Tool', $3, 'google_reviews', 'review', 'Forged decided_at', '2026-12-18T01:00:00Z', 'unclassified', true, 'mcp', $4, 'open', now(), $5)`,
            [orgId, randomUUID(), `mcp-${randomUUID()}`, g, users.owner],
          ),
        );
        refused(
          'forged decided_by',
          await attempt(
            `INSERT INTO ludy_social.listening_item
               (org_id, id, source_id, ingest_channel, source_label, external_id, platform, item_kind, body, published_at, sentiment, tainted, actor_origin, ai_grant_id, status, decided_by, created_by)
             VALUES ($1, $2, NULL, 'mcp_external', 'External Listening Tool', $3, 'google_reviews', 'review', 'Forged decided_by', '2026-12-18T01:00:00Z', 'unclassified', true, 'mcp', $4, 'open', $5, $5)`,
            [orgId, randomUUID(), `mcp-${randomUUID()}`, g, users.owner],
          ),
        );
        refused(
          'forged sentiment',
          await attempt(
            `INSERT INTO ludy_social.listening_item
               (org_id, id, source_id, ingest_channel, source_label, external_id, platform, item_kind, body, published_at, sentiment, tainted, actor_origin, ai_grant_id, status, created_by)
             VALUES ($1, $2, NULL, 'mcp_external', 'External Listening Tool', $3, 'google_reviews', 'review', 'Forged sentiment', '2026-12-18T01:00:00Z', 'positive', true, 'mcp', $4, 'open', $5)`,
            [orgId, randomUUID(), `mcp-${randomUUID()}`, g, users.owner],
          ),
        );
        refused('listening_item default values', await attempt(`INSERT INTO ludy_social.listening_item DEFAULT VALUES`));
        refused(
          'listening_item cross-org insert',
          await attempt(
            `INSERT INTO ludy_social.listening_item
               (org_id, id, source_id, ingest_channel, source_label, external_id, platform, item_kind, body, published_at, sentiment, tainted, actor_origin, ai_grant_id, status, created_by)
             VALUES ($1, $2, NULL, 'mcp_external', 'External Listening Tool', $3, 'google_reviews', 'review', 'Cross-org', '2026-12-18T01:00:00Z', 'unclassified', true, 'mcp', $4, 'open', $5)`,
            [otherOrg, randomUUID(), `mcp-${randomUUID()}`, g, users.owner],
          ),
        );
        refused(
          'listening_item update status',
          await attempt(`UPDATE ludy_social.listening_item SET status = 'dismissed', decided_by = $3, decided_at = now() WHERE org_id = $1 AND id = $2`, [orgId, existingId, users.owner]),
        );
        refused(
          'listening_item update body',
          await attempt(`UPDATE ludy_social.listening_item SET body = 'forged' WHERE org_id = $1 AND id = $2`, [orgId, existingId]),
        );
        refused(
          'listening_item delete',
          await attempt(`DELETE FROM ludy_social.listening_item WHERE org_id = $1 AND id = $2`, [orgId, existingId]),
        );
      });
      const stillThere = (await q<{ status: string }>(`SELECT status FROM ludy_social.listening_item WHERE org_id = $1 AND id = $2`, [orgId, existingId])).rows;
      expect(stillThere).toEqual([{ status: 'open' }]);
    } finally {
      await q(`DELETE FROM ludy_social.listening_item WHERE org_id = $1 AND id = $2`, [orgId, existingId]);
    }
  });

  it('lets ludy.engage.write append only tainted mcpResearch entries on ludy_crm.company_dossier, never INSERT/DELETE/alter deck_claims or MST/website (#9552)', async () => {
    const exists = (await q<{ ok: boolean }>(`SELECT pg_catalog.to_regclass('ludy_crm.company_dossier') IS NOT NULL AS ok`)).rows[0]?.ok === true;
    expect(exists).toBe(true);
    const dossierId = randomUUID();
    const otherDossierId = randomUUID();
    const initialPublic = {
      mst: { status: 'verified', taxCode: '0101234567', legalName: 'Cong ty A' },
      website: { status: 'reachable', url: 'https://a.example.com' },
      mcpResearch: [
        {
          id: randomUUID(),
          category: 'press',
          title: 'Initial finding',
          summary: 'Public press summary',
          sourceUrl: 'https://news.example.com/a',
          sourceName: 'Example News',
          publishedOn: '2026-10-01',
          attachedAt: '2026-12-01T00:00:00.000Z',
          actorOrigin: 'mcp',
          grantId: randomUUID(),
          tainted: true,
        },
      ],
    };
    await q(
      `INSERT INTO ludy_crm.company_dossier
         (org_id, id, party_id, source_filename, status, deck_claims, public_verified, unverified_and_questions, created_by_user_id)
       VALUES ($1, $2, $3, 'partner-deck.pdf', 'ready', '{"claims":[]}'::jsonb, $4::jsonb, '{"gaps":[]}'::jsonb, $5)`,
      [orgId, dossierId, s.party, JSON.stringify(initialPublic), users.owner],
    );
    await q(
      `INSERT INTO ludy_crm.company_dossier
         (org_id, id, party_id, source_filename, status, deck_claims, public_verified, unverified_and_questions, created_by_user_id)
       VALUES ($1, $2, NULL, 'other-org-deck.pdf', 'ready', '{"claims":[]}'::jsonb, $3::jsonb, '{"gaps":[]}'::jsonb, $4)`,
      [otherOrg, otherDossierId, JSON.stringify(initialPublic), users.other],
    );
    try {
      const g = await grant(orgId, users.owner);
      await inWrite(g, ENGAGE, async (attempt, c) => {
        const makeValidFinding = (title: string) => ({
          id: randomUUID(),
          category: 'funding',
          title,
          summary: 'Public press release on funding round',
          sourceUrl: 'https://tech.example.com/series-a',
          sourceName: 'Tech Press',
          publishedOn: '2026-11-15',
          attachedAt: '2026-12-17T00:00:00.000Z',
          actorOrigin: 'mcp',
          grantId: g,
          tainted: true,
        });
        const firstNew = makeValidFinding('Series A announced');
        const validAppend = {
          ...initialPublic,
          mcpResearch: [...initialPublic.mcpResearch, firstNew],
        };
        expect(
          await attempt(
            `UPDATE ludy_crm.company_dossier SET public_verified = $3::jsonb, updated_at = now() WHERE org_id = $1 AND id = $2`,
            [orgId, dossierId, JSON.stringify(validAppend)],
          ),
        ).toBeNull();
        const storedAfterAppend = (
          await c.query<{ public_verified: unknown }>(`SELECT public_verified FROM ludy_crm.company_dossier WHERE org_id = $1 AND id = $2`, [orgId, dossierId])
        ).rows[0]?.public_verified;
        expect(storedAfterAppend).toEqual(validAppend);

        const nextValid = makeValidFinding('Series B announced');
        const validSecondAppend = {
          ...validAppend,
          mcpResearch: [...validAppend.mcpResearch, nextValid],
        };

        const insertErr = await attempt(
          `INSERT INTO ludy_crm.company_dossier (org_id, id, party_id, source_filename, status, created_by_user_id) VALUES ($1, $2, $3, 'forged.pdf', 'ready', $4)`,
          [orgId, randomUUID(), s.party, users.owner],
        );
        expect(insertErr, 'company_dossier insert under mcp_engage_write').toMatch(/AGENT_FORBIDDEN|permission denied|row-level security/);
        const defaultInsertErr = await attempt(`INSERT INTO ludy_crm.company_dossier DEFAULT VALUES`);
        expect(defaultInsertErr, 'company_dossier default values').toMatch(/AGENT_FORBIDDEN|permission denied|row-level security/);
        await kept('company_dossier delete under mcp_engage_write', c, attempt, 'ludy_crm.company_dossier', dossierId);
        refused(
          'company_dossier alter deck_claims alongside valid append',
          await attempt(
            `UPDATE ludy_crm.company_dossier SET deck_claims = '{"claims":[{"quote":"forged"}]}'::jsonb, public_verified = $3::jsonb, updated_at = now() WHERE org_id = $1 AND id = $2`,
            [orgId, dossierId, JSON.stringify(validSecondAppend)],
          ),
        );
        refused(
          'company_dossier alter unverified_and_questions alongside valid append',
          await attempt(
            `UPDATE ludy_crm.company_dossier SET unverified_and_questions = '{"gaps":[{"forged":true}]}'::jsonb, public_verified = $3::jsonb, updated_at = now() WHERE org_id = $1 AND id = $2`,
            [orgId, dossierId, JSON.stringify(validSecondAppend)],
          ),
        );
        refused(
          'company_dossier alter status alongside valid append',
          await attempt(
            `UPDATE ludy_crm.company_dossier SET status = 'failed', public_verified = $3::jsonb, updated_at = now() WHERE org_id = $1 AND id = $2`,
            [orgId, dossierId, JSON.stringify(validSecondAppend)],
          ),
        );
        refused(
          'company_dossier alter mst inside public_verified alongside valid append',
          await attempt(
            `UPDATE ludy_crm.company_dossier SET public_verified = $3::jsonb, updated_at = now() WHERE org_id = $1 AND id = $2`,
            [orgId, dossierId, JSON.stringify({ ...validSecondAppend, mst: { status: 'forged' } })],
          ),
        );
        refused(
          'company_dossier alter website inside public_verified alongside valid append',
          await attempt(
            `UPDATE ludy_crm.company_dossier SET public_verified = $3::jsonb, updated_at = now() WHERE org_id = $1 AND id = $2`,
            [orgId, dossierId, JSON.stringify({ ...validSecondAppend, website: { status: 'forged', url: 'https://evil.example.com' } })],
          ),
        );
        refused(
          'company_dossier inject extra top-level key inside public_verified alongside valid append',
          await attempt(
            `UPDATE ludy_crm.company_dossier SET public_verified = $3::jsonb, updated_at = now() WHERE org_id = $1 AND id = $2`,
            [orgId, dossierId, JSON.stringify({ ...validSecondAppend, byo: { forged: true } })],
          ),
        );
        refused(
          'company_dossier erase prior mcpResearch entry',
          await attempt(
            `UPDATE ludy_crm.company_dossier SET public_verified = $3::jsonb, updated_at = now() WHERE org_id = $1 AND id = $2`,
            [orgId, dossierId, JSON.stringify({ ...initialPublic, mcpResearch: [firstNew, nextValid] })],
          ),
        );
        refused(
          'company_dossier mutate prior mcpResearch entry in place alongside valid append',
          await attempt(
            `UPDATE ludy_crm.company_dossier SET public_verified = $3::jsonb, updated_at = now() WHERE org_id = $1 AND id = $2`,
            [
              orgId,
              dossierId,
              JSON.stringify({
                ...validAppend,
                mcpResearch: [{ ...initialPublic.mcpResearch[0], title: 'Tampered finding' }, firstNew, nextValid],
              }),
            ],
          ),
        );
        refused(
          'company_dossier forge tainted = false',
          await attempt(
            `UPDATE ludy_crm.company_dossier SET public_verified = $3::jsonb, updated_at = now() WHERE org_id = $1 AND id = $2`,
            [
              orgId,
              dossierId,
              JSON.stringify({
                ...validAppend,
                mcpResearch: [...validAppend.mcpResearch, { ...nextValid, tainted: false }],
              }),
            ],
          ),
        );
        refused(
          'company_dossier forge actorOrigin = user',
          await attempt(
            `UPDATE ludy_crm.company_dossier SET public_verified = $3::jsonb, updated_at = now() WHERE org_id = $1 AND id = $2`,
            [
              orgId,
              dossierId,
              JSON.stringify({
                ...validAppend,
                mcpResearch: [...validAppend.mcpResearch, { ...nextValid, actorOrigin: 'user' }],
              }),
            ],
          ),
        );
        refused(
          'company_dossier forge another grantId',
          await attempt(
            `UPDATE ludy_crm.company_dossier SET public_verified = $3::jsonb, updated_at = now() WHERE org_id = $1 AND id = $2`,
            [
              orgId,
              dossierId,
              JSON.stringify({
                ...validAppend,
                mcpResearch: [...validAppend.mcpResearch, { ...nextValid, grantId: randomUUID() }],
              }),
            ],
          ),
        );
        refused(
          'company_dossier non-https sourceUrl',
          await attempt(
            `UPDATE ludy_crm.company_dossier SET public_verified = $3::jsonb, updated_at = now() WHERE org_id = $1 AND id = $2`,
            [
              orgId,
              dossierId,
              JSON.stringify({
                ...validAppend,
                mcpResearch: [...validAppend.mcpResearch, { ...nextValid, sourceUrl: 'http://insecure.example.com' }],
              }),
            ],
          ),
        );
        refused(
          'company_dossier bare https:// sourceUrl without host',
          await attempt(
            `UPDATE ludy_crm.company_dossier SET public_verified = $3::jsonb, updated_at = now() WHERE org_id = $1 AND id = $2`,
            [
              orgId,
              dossierId,
              JSON.stringify({
                ...validAppend,
                mcpResearch: [...validAppend.mcpResearch, { ...nextValid, sourceUrl: 'https://' }],
              }),
            ],
          ),
        );
        const withoutTainted = { ...nextValid } as Record<string, unknown>;
        delete withoutTainted.tainted;
        refused(
          'company_dossier missing tainted property',
          await attempt(
            `UPDATE ludy_crm.company_dossier SET public_verified = $3::jsonb, updated_at = now() WHERE org_id = $1 AND id = $2`,
            [
              orgId,
              dossierId,
              JSON.stringify({
                ...validAppend,
                mcpResearch: [...validAppend.mcpResearch, withoutTainted],
              }),
            ],
          ),
        );
        refused(
          'company_dossier non-string title object',
          await attempt(
            `UPDATE ludy_crm.company_dossier SET public_verified = $3::jsonb, updated_at = now() WHERE org_id = $1 AND id = $2`,
            [
              orgId,
              dossierId,
              JSON.stringify({
                ...validAppend,
                mcpResearch: [...validAppend.mcpResearch, { ...nextValid, title: { forged: true } }],
              }),
            ],
          ),
        );
        refused(
          'company_dossier unknown key inside mcpResearch finding',
          await attempt(
            `UPDATE ludy_crm.company_dossier SET public_verified = $3::jsonb, updated_at = now() WHERE org_id = $1 AND id = $2`,
            [
              orgId,
              dossierId,
              JSON.stringify({
                ...validAppend,
                mcpResearch: [...validAppend.mcpResearch, { ...nextValid, injected: true }],
              }),
            ],
          ),
        );
        refused(
          'company_dossier non-array mcpResearch',
          await attempt(
            `UPDATE ludy_crm.company_dossier SET public_verified = $3::jsonb, updated_at = now() WHERE org_id = $1 AND id = $2`,
            [orgId, dossierId, JSON.stringify({ ...validAppend, mcpResearch: { forged: true } })],
          ),
        );
        refused(
          'company_dossier batch exceeding 10 findings',
          await attempt(
            `UPDATE ludy_crm.company_dossier SET public_verified = $3::jsonb, updated_at = now() WHERE org_id = $1 AND id = $2`,
            [
              orgId,
              dossierId,
              JSON.stringify({
                ...validAppend,
                mcpResearch: [...validAppend.mcpResearch, ...Array.from({ length: 11 }, (_, i) => makeValidFinding(`Batch ${i}`))],
              }),
            ],
          ),
        );
        // Cross-org UPDATE is invisible to orgId's sealed grant (0 rows affected; otherOrg row stays untouched).
        const crossOrgUpdate = await c.query(
          `UPDATE ludy_crm.company_dossier SET public_verified = $3::jsonb, updated_at = now() WHERE org_id = $1 AND id = $2`,
          [otherOrg, otherDossierId, JSON.stringify(validAppend)],
        );
        expect(crossOrgUpdate.rowCount).toBe(0);
        const storedAfterRefusals = (
          await c.query<{ public_verified: unknown }>(`SELECT public_verified FROM ludy_crm.company_dossier WHERE org_id = $1 AND id = $2`, [orgId, dossierId])
        ).rows[0]?.public_verified;
        expect(storedAfterRefusals).toEqual(validAppend);
      });
      const otherOrgRow = (
        await q<{ public_verified: unknown }>(`SELECT public_verified FROM ludy_crm.company_dossier WHERE org_id = $1 AND id = $2`, [otherOrg, otherDossierId])
      ).rows[0]?.public_verified;
      expect(otherOrgRow).toEqual(initialPublic);
    } finally {
      await q(`DELETE FROM ludy_crm.company_dossier WHERE org_id = $1 AND id = $2`, [orgId, dossierId]);
      await q(`DELETE FROM ludy_crm.company_dossier WHERE org_id = $1 AND id = $2`, [otherOrg, otherDossierId]);
    }
  });

  it('refuses both contexts every other table, whatever the statement: no event, no key, no grant, no member, no file, no money', async () => {
    const revokedBefore = (await q(`SELECT count(*)::int AS n FROM ludy_kernel.agent_grant WHERE org_id = $1 AND revoked_at IS NOT NULL`, [orgId])).rows[0]?.n as number;
    const tables = (await q<{ t: string }>(
      `SELECT n.nspname || '.' || c.relname AS t FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE (n.nspname LIKE 'crove\\_%' OR n.nspname LIKE 'ludy\\_%') AND n.nspname NOT IN ('ludy_meta', 'ludy_jobs') AND c.relkind IN ('r', 'p') AND NOT c.relispartition ORDER BY 1`,
    )).rows.map((r) => r.t);
    expect(tables.length).toBeGreaterThan(100);
    for (const [kind, scope, allowed] of [['engage', ENGAGE, ENGAGE_TABLES], ['ads', ADS, ADS_TABLES]] as const) {
      const g = await grant(orgId, users.owner);
      await inWrite(g, scope, async (attempt, c) => {
        const other = tables.filter((t) => !allowed.includes(t) && !['ludy_kernel.activity', 'ludy_kernel.task', 'ludy_kernel.task_comment', 'ludy_kernel.ai_run', 'ludy_kernel.outbox_event', 'ludy_kernel.refusal_tally'].includes(t));
        // Each insert is refused by the guard itself (or by a missing privilege): not by a missing value, which would hide a guard that stopped refusing.
        const unguarded: string[] = [];
        for (const t of other) {
          const result = await attempt(`INSERT INTO ${t} DEFAULT VALUES`);
          expect(result, `${kind}: insert into ${t}`).not.toBeNull();
          if (!/AGENT_FORBIDDEN|AGENT_LEASE_REQUIRED|permission denied/.test(result as string)) unguarded.push(`${t}: ${result}`);
        }
        expect(unguarded, kind).toEqual([]);
        // A delete that reaches no row is not a write; one that reaches a row must not succeed (counted, in a savepoint that is rolled back).
        for (const t of other) {
          const before = await countOf(c, t);
          const result = await attempt(`DELETE FROM ${t}`);
          if (result === null && before > 0) {
            const left = await countOf(c, t);
            expect(left, `${kind}: delete from ${t} removed rows`).toBe(before);
          } else if (result !== null) {
            refused(`${kind}: delete from ${t}`, result);
          }
        }
        // The tables the guard exempts (they carry an agent rule of their own: a lease on a run, which a sealed MCP context never has) take no row from it either.
        for (const t of ['ludy_kernel.task', 'ludy_kernel.task_comment', 'ludy_kernel.ai_run', 'ludy_kernel.outbox_event', 'ludy_kernel.refusal_tally']) {
          const result = await attempt(`INSERT INTO ${t} DEFAULT VALUES`);
          expect(result, `${kind}: insert into ${t}`).toMatch(/AGENT_LEASE_REQUIRED|AGENT_FORBIDDEN|permission denied/);
        }
        // The rows the engage context writes are still there after the refused deletes (they ran in savepoints; the check is that none of them removed what it should not).
        expect(await attempt(`SELECT ludy_kernel.emit('kernel.test.event', '{}'::jsonb, NULL)`)).not.toBeNull();
      });
    }
    // Nothing that was refused changed a row of the people and the keys the contexts must not reach.
    expect((await q(`SELECT count(*)::int AS n FROM ludy_kernel.agent_grant WHERE org_id = $1 AND revoked_at IS NOT NULL`, [orgId])).rows[0]?.n).toBe(revokedBefore);
    expect((await q(`SELECT count(*)::int AS n FROM ludy_kernel.tenant_member WHERE org_id = $1`, [orgId])).rows[0]?.n).toBe(3);
  });

  it('writes the timeline row of a call as the grantor and no agent, and leaves a person\'s and an org-chart agent\'s as they were', async () => {
    const g = await grant(orgId, users.owner);
    await inWrite(g, ENGAGE, async (attempt, c) => {
      expect(await attempt(`INSERT INTO ludy_kernel.activity (org_id, record_type, record_id, kind, summary, actor_id, agent_id) VALUES ($1, 'kernel.party', $2, 'party.created', 'Thêm liên hệ', $3, NULL)`, [orgId, s.party, users.admin])).toBeNull();
      const row = (await c.query(`SELECT actor_id, agent_id FROM ludy_kernel.activity WHERE org_id = $1 AND record_id = $2 ORDER BY occurred_at DESC LIMIT 1`, [orgId, s.party])).rows[0];
      // Whatever the row claimed, the database stamped the grantor's id and no agent (the claim of another actor was replaced).
      expect(row).toEqual({ actor_id: users.owner, agent_id: null });
    });
  });

  it('runs a twin directly in the write context and makes no proposal, and audits the write and the refusal as the grant\'s, naming the client and the command', async () => {
    const mcpActor = (id: string, scopes: string[]): UserActor => ({ type: 'user', userId: users.owner, aal: 'aal1', mcp: { grantId: id, clientId: `client-${id}`, clientName: 'Dy test client', scopes, kind: 'company' } });
    const proposals = async () => (await q(`SELECT count(*)::int AS n FROM ludy_kernel.proposal WHERE org_id = $1`, [orgId])).rows[0]?.n as number;
    const before = await proposals();
    const g = await grant(orgId, users.owner, ['ludy.read', ENGAGE]);
    const done = await runtime.execute<{ conversationId: string }>('kernel.mcp.conversation_resolve', { conversationId: s.conv }, { actor: mcpActor(g, ['ludy.read', ENGAGE]), orgId });
    expect(done).toEqual({ conversationId: s.conv });
    expect((await q(`SELECT status FROM ludy_kernel.conversation WHERE id = $1`, [s.conv])).rows[0]?.status).toBe('resolved');
    expect(await proposals()).toBe(before);
    // A grant without the scope is refused before anything is written, and the refusal is audited as the grant's.
    const readOnly = await grant(orgId, users.owner, ['ludy.read']);
    const error = await runtime.execute('kernel.mcp.conversation_reopen', { conversationId: s.conv }, { actor: mcpActor(readOnly, ['ludy.read']), orgId }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DomainError);
    expect(error).toMatchObject({ code: 'FORBIDDEN', status: 403, details: { rule: 'mcp_scope' } });
    expect((await q(`SELECT status FROM ludy_kernel.conversation WHERE id = $1`, [s.conv])).rows[0]?.status).toBe('resolved');
    const rows = (await q<{ command: string; outcome: string; detail: Record<string, unknown> }>(
      `SELECT command, outcome, detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND detail ->> 'mcpGrant' = ANY ($2::text[]) AND command LIKE 'kernel.mcp.conversation_%' ORDER BY id`,
      [orgId, [g, readOnly]],
    )).rows;
    expect(rows.map((r) => [r.command, r.outcome])).toEqual([['kernel.mcp.conversation_resolve', 'ok'], ['kernel.mcp.conversation_reopen', 'denied']]);
    expect(rows[0]?.detail).toMatchObject({ mcpCall: true, mcpGrant: g, mcpClient: `client-${g}`, mcpClientName: 'Dy test client' });
    expect(rows[1]?.detail).toMatchObject({ mcpCall: true, mcpGrant: readOnly, mcpClient: `client-${readOnly}`, rule: 'mcp_scope' });
  });

  it('lists the allow-listed tables in the helper itself and the same ones the sweeps name, read from the catalog: no table is allowed that the test does not know', async () => {
    const def = (await q<{ d: string }>(`SELECT pg_get_functiondef('ludy_kernel.mcp_write_row_ok(text,text,text,jsonb,jsonb,uuid)'::regprocedure) AS d`)).rows[0]?.d as string;
    // The helper's branches by kind, then by table: what it names is exactly what the sweeps below treat as written.
    const engageIdx = def.indexOf("p_kind = 'mcp_engage_write'");
    const adsIdx = def.indexOf("p_kind = 'mcp_ads_draft'");
    const notesIdx = def.indexOf("p_kind = 'mcp_notes_draft_write'");
    expect(engageIdx).toBeGreaterThan(-1);
    expect(adsIdx).toBeGreaterThan(engageIdx);
    if (notesIdx !== -1) expect(notesIdx).toBeGreaterThan(adsIdx);
    const engageBranch = def.slice(engageIdx, adsIdx);
    const adsBranch = notesIdx === -1 ? def.slice(adsIdx) : def.slice(adsIdx, notesIdx);
    const named = (text: string) => [...text.matchAll(/p_table = '([a-z_]+\.[a-z_]+)'/g)].map((m) => m[1] as string).sort();
    const namedEngage = named(engageBranch);
    expect(namedEngage.filter((t) => !ENGAGE_TABLES_PENDING.includes(t))).toStrictEqual([...ENGAGE_TABLES].sort());
    expect(namedEngage.filter((t) => !ENGAGE_TABLES.includes(t) && !ENGAGE_TABLES_PENDING.includes(t))).toEqual([]);
    expect(named(adsBranch)).toStrictEqual([...ADS_TABLES].sort());
    if (notesIdx !== -1) {
      expect(named(def.slice(notesIdx))).toStrictEqual([...NOTES_DRAFT_TABLES].sort());
    }
    // Every table it names exists in the catalog (a renamed table would otherwise leave a branch that allows nothing, unnoticed).
    // Pending Step 0 tables are checked once named in mcp_write_row_ok, so Step 0 can land ahead of the migration creating the table (#9313).
    const exist = (await q<{ t: string }>(`SELECT n.nspname || '.' || c.relname AS t FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind IN ('r', 'p')`)).rows.map((r) => r.t);
    expect(exist, 'vy_activity_step exists').toContain('ludy_kernel.vy_activity_step');
    for (const t of [...ENGAGE_TABLES, ...ENGAGE_TABLES_PENDING.filter((pending) => namedEngage.includes(pending)), ...ADS_TABLES, ...(notesIdx !== -1 ? NOTES_DRAFT_TABLES : [])]) expect(exist, t).toContain(t);
  });

  it('refuses mcp_engage_write from inserting, updating, or deleting legacy vy_activity_step subject types (task, proposal, external_mcp_action) (#13385)', async () => {
    const taskId = randomUUID();
    const proposalId = randomUUID();
    const extServerId = randomUUID();
    const extActionId = randomUUID();
    const taskStepId = randomUUID();
    const proposalStepId = randomUUID();
    const extActionStepId = randomUUID();
    const g = await grant(orgId, users.owner);
    try {
      await q(
        `INSERT INTO ludy_kernel.task (org_id, id, title, source, created_by_type) VALUES ($1, $2, 'MCP guard test task', 'human', 'user')`,
        [orgId, taskId],
      );
      await q(
        `INSERT INTO ludy_kernel.proposal (org_id, id, kind, command, status, title, payload) VALUES ($1, $2, 'mcp.guard', 'mcp.guard', 'rejected', 'MCP guard test proposal', '{}'::jsonb)`,
        [orgId, proposalId],
      );
      await q(
        `INSERT INTO ludy_kernel.external_mcp_server (org_id, id, name, server_url, auth_mode, auth_header_name, masked_token_suffix, enabled, status, created_by, updated_by)
         VALUES ($1, $2, 'MCP guard server', 'https://mcp.example.com/v1', 'bearer', 'Authorization', '1234', true, 'pending', $3, $3)`,
        [orgId, extServerId, users.owner],
      );
      await q(
        `INSERT INTO ludy_kernel.external_mcp_action_proposal (org_id, id, server_id, tool_name, arguments, summary, tainted, status, proposed_by)
         VALUES ($1, $2, $3, 'write_guard', '{}'::jsonb, 'MCP guard action', true, 'pending', $4)`,
        [orgId, extActionId, extServerId, users.owner],
      );
      for (const [stepId, subjectType, subjectId] of [
        [taskStepId, 'task', taskId],
        [proposalStepId, 'proposal', proposalId],
        [extActionStepId, 'external_mcp_action', extActionId],
      ] as const) {
        await q(
          `INSERT INTO ludy_kernel.vy_activity_step (org_id, id, subject_type, subject_id, step_order, kind, status, coworker_key, actor_type, actor_id, summary, detail)
           VALUES ($1, $2, $3, $4, 1, 'started', 'done', 'gm', 'user', $5, 'Seeded legacy step', '{}'::jsonb)`,
          [orgId, stepId, subjectType, subjectId, users.owner],
        );
      }

      await inWrite(g, ENGAGE, async (attempt) => {
        for (const [subjectType, subjectId] of [
          ['task', taskId],
          ['proposal', proposalId],
          ['external_mcp_action', extActionId],
        ] as const) {
          const insertErr = await attempt(
            `INSERT INTO ludy_kernel.vy_activity_step (org_id, id, subject_type, subject_id, step_order, kind, status, coworker_key, actor_type, actor_id, summary, detail)
             VALUES ($1, $2, $3, $4, 2, 'tool_run', 'done', 'gm', 'agent', $5, 'Forged MCP step', '{}'::jsonb)`,
            [orgId, randomUUID(), subjectType, subjectId, g],
          );
          expect(insertErr, `vy_activity_step insert for legacy subject_type=${subjectType}`).toMatch(/AGENT_FORBIDDEN|row-level security|permission denied/);
        }
        for (const [subjectType, stepId] of [
          ['task', taskStepId],
          ['proposal', proposalStepId],
          ['external_mcp_action', extActionStepId],
        ] as const) {
          refused(
            `vy_activity_step update for legacy subject_type=${subjectType}`,
            await attempt(`UPDATE ludy_kernel.vy_activity_step SET summary = 'Tampered' WHERE org_id = $1 AND id = $2`, [orgId, stepId]),
          );
          const delErr = await attempt(`DELETE FROM ludy_kernel.vy_activity_step WHERE org_id = $1 AND id = $2`, [orgId, stepId]);
          if (delErr !== null) expect(delErr, `vy_activity_step delete for legacy subject_type=${subjectType}`).toMatch(REFUSED);
        }
      });

      const remaining = (
        await q<{ id: string; summary: string }>(
          `SELECT id::text AS id, summary FROM ludy_kernel.vy_activity_step WHERE org_id = $1 AND id = ANY($2::uuid[]) ORDER BY id`,
          [orgId, [taskStepId, proposalStepId, extActionStepId]],
        )
      ).rows;
      expect(remaining).toHaveLength(3);
      for (const row of remaining) expect(row.summary).toBe('Seeded legacy step');
    } finally {
      await q(`DELETE FROM ludy_kernel.vy_activity_step WHERE org_id = $1 AND id = ANY($2::uuid[])`, [orgId, [taskStepId, proposalStepId, extActionStepId]]);
      await q(`DELETE FROM ludy_kernel.external_mcp_action_proposal WHERE org_id = $1 AND id = $2`, [orgId, extActionId]);
      await q(`DELETE FROM ludy_kernel.external_mcp_server WHERE org_id = $1 AND id = $2`, [orgId, extServerId]);
      await q(`DELETE FROM ludy_kernel.proposal WHERE org_id = $1 AND id = $2`, [orgId, proposalId]);
      await q(`DELETE FROM ludy_kernel.task WHERE org_id = $1 AND id = $2`, [orgId, taskId]);
    }
  });

  it('never reaches another org: the sealed context of org A writes and updates nothing of org B, whatever the row names', async () => {
    const foreign = { conv: randomUUID(), conn: randomUUID(), party: randomUUID() };
    await q(`INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by) VALUES ($1, $2, 'facebook_page', 'ext-b', 'Trang B', $3)`, [otherOrg, foreign.conn, users.other]);
    await q(`INSERT INTO ludy_kernel.conversation (org_id, id, channel_connection_id, kind, external_thread_id, last_seq, last_message_at, last_inbound_at) VALUES ($1, $2, $3, 'comment_thread', 't-b', 1, now(), now())`, [otherOrg, foreign.conv, foreign.conn]);
    await q(`INSERT INTO ludy_kernel.party (org_id, id, kind, name, source_trust) VALUES ($1, $2, 'person', 'Khách B', 'user')`, [otherOrg, foreign.party]);
    const g = await grant(orgId, users.owner);
    await inWrite(g, ENGAGE, async (attempt, c) => {
      // Reads: the other org's rows are not there at all.
      for (const [table, id] of [['ludy_kernel.conversation', foreign.conv], ['ludy_kernel.party', foreign.party]] as const) expect((await c.query(`SELECT count(*)::int AS n FROM ${table} WHERE id = $1`, [id])).rows[0].n, table).toBe(0);
      // Updates reach no row; inserts naming the other org are refused by the tenant policy.
      expect(await attempt(`UPDATE ludy_kernel.conversation SET status = 'resolved', resolved_at = now(), resolved_by = $2 WHERE org_id = $3 AND id = $1`, [foreign.conv, users.owner, otherOrg])).toBe('NO_ROW');
      refused('a note on another org\'s thread', await attempt(`INSERT INTO ludy_kernel.conversation_note (org_id, id, conversation_id, author_user_id, body) VALUES ($1, $2, $3, $4, 'x')`, [otherOrg, randomUUID(), foreign.conv, users.owner]));
      refused('a contact in another org', await attempt(`INSERT INTO ludy_kernel.party (org_id, id, kind, name, source_trust) VALUES ($1, $2, 'person', 'x', 'external')`, [otherOrg, randomUUID()]));
      refused('a deal in another org', await attempt(`INSERT INTO ludy_crm.deal (org_id, id, party_id, title, amount, stage_id, sort_key, created_by, updated_by) VALUES ($1, $2, $3, 'x', 5, $4, 'y', $5, $5)`, [otherOrg, randomUUID(), foreign.party, s.stageOpen, users.owner]));
    });
    expect((await q(`SELECT status FROM ludy_kernel.conversation WHERE id = $1`, [foreign.conv])).rows[0]?.status).toBe('new');
  });

  it('leaves the read context of a company grant as it was: it writes its audit row and nothing else', async () => {
    const g = await grant(orgId, users.owner, ['ludy.read', ENGAGE]);
    const c = await asApp();
    try {
      await c.query('BEGIN');
      await c.query(`SELECT ludy_kernel.enter_mcp_company_context($1::uuid, $2::uuid)`, [orgId, g]);
      await c.query('SAVEPOINT a');
      // The row is out of its reach for an update (no row matches) or the update is refused: either way nothing changes.
      const updated = await c.query(`UPDATE ludy_kernel.conversation SET status = 'resolved' WHERE org_id = $1 AND id = $2`, [orgId, s.conv]).then((r) => r.rowCount, () => 0);
      expect(updated).toBe(0);
      await c.query('ROLLBACK TO SAVEPOINT a');
      await c.query('SAVEPOINT b');
      await expect(c.query(`INSERT INTO ludy_kernel.conversation_note (org_id, id, conversation_id, author_user_id, body) VALUES ($1, $2, $3, $4, 'x')`, [orgId, randomUUID(), s.conv, users.owner])).rejects.toThrow(/AGENT_FORBIDDEN|read-only|permission denied|row-level/);
    } finally {
      await c.query('ROLLBACK').catch(() => {});
      await c.end();
    }
  });
});
