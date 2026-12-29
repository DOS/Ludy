// SPDX-License-Identifier: AGPL-3.0-only
// The mail tables are closed to the sealed contexts of an MCP grant (#3956, review follow-up N2 of #3941, widened in #4571; ADR-0051 decision 12 opens conversations and CRM to a grant and says "nothing else new"):
// - a sealed MCP context reads no row of mail_event, mail_suppression, inbound_message, today_mail or ludy_social.notification_mail_off and no non-reply row of mail_message, whatever its kind starts as `mcp_`:
//   the company, member, draft, proposal and Engage kinds and a kind that does not exist yet, whole-org scope or entity scope, and writes none (insert, update and delete are refused with 42501 or filter to 0 rows);
// - the one exception is the reply row of a conversation thread (`kernel.conversation.reply`), which #3941 lets a grant read exactly as far as it may read the thread (PO decision on #3956, option C): a company grant
//   reads the reply rows of every thread, a member grant those of the threads its member may read, and no grant reads the reply row of a thread it may not;
// - nothing moves for anyone else: a person reads the org's rows (their own on today_mail and notification_mail_off), an org-chart agent context with no sealed kind keeps its read on org mail tables and reads none of the per-user tables, and no context reads another org;
// - the sealed kind `member_vy` (ADR-0049, not covered by the `mcp_` prefix): reads none of mail_message (reply or non-reply), mail_event, mail_suppression, inbound_message, today_mail, or ludy_social.notification_mail_off (the four org mail tables are closed by member_vy_sealed_closed, the two per-user tables by their per-user restrictive policies), and writes none of any mail table (refused with 42501 by agent_write_guard or 0 rows filtered by RLS);
// - the real entries (enter_mcp_company_context, enter_mcp_member_context, enter_member_vy_context) match the sealed expectations above;
// - the closure is a ratchet across all non-system schemas (`crove_*` / `ludy_*`) for mail-like tables (`mail`, `inbound`, `digest`): every tenant-readable table must appear with an explicit MCP + member_vy closure decision (`mcp_sealed_closed`, `own_user_policy`, or `open_non_pii`), and every internal table must remain inaccessible to ludy_tenant and PUBLIC with RLS enabled.
// The sealed contexts are written by the superuser (ctx_write) in the exact shape the entries write, then read as ludy_tenant.
// Part of the invariant suite: its fixtures are its own, and it imports package code under test, never helpers from outside test/invariant/.
// Set CROVE_TEST_ADMIN_URL to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime, type UserActor } from '@ludy/kernel-runtime';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';
import { aiRunFeature } from './fixtures/ai-run-feature.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const KERNEL_MAIL_TABLES = [
  'ludy_kernel.mail_message',
  'ludy_kernel.mail_event',
  'ludy_kernel.mail_suppression',
  'ludy_kernel.inbound_message',
  'ludy_kernel.today_mail',
] as const;
const MAIL_TABLES = [...KERNEL_MAIL_TABLES, 'ludy_social.notification_mail_off'] as const;
const MEMBER_VY_CLOSED_MAIL_TABLES = [
  'ludy_kernel.inbound_message',
  'ludy_kernel.mail_event',
  'ludy_kernel.mail_message',
  'ludy_kernel.mail_suppression',
] as const;

type TenantMailRatchetEntry = {
  readonly mcp: 'mcp_sealed_closed' | 'mcp_sealed_closed_split' | 'own_user_policy' | 'open_non_pii';
  readonly memberVy: 'own_user_policy' | 'member_vy_sealed_closed' | 'open_non_pii';
  readonly ownPolicyName?: string;
  readonly allowedColumns?: readonly string[];
  readonly reason: string;
};

// Explicit closure decisions for every tenant-readable mail/inbound/digest table across all non-system schemas.
const TENANT_READABLE_MAIL_RATCHET: Record<string, TenantMailRatchetEntry> = {
  'ludy_crm.rep_mailbox_connection': {
    mcp: 'mcp_sealed_closed',
    memberVy: 'member_vy_sealed_closed',
    reason: 'CRM Wave J4 (#13111, graduated from Step 0 #13118) sales rep Gmail/Microsoft 365 mailbox connection metadata: closed to all mcp_* kinds by mcp_sealed_closed and to member_vy by member_vy_sealed_closed, with agent_write_guard.',
  },
  'ludy_crm.rep_mailbox_message': {
    mcp: 'mcp_sealed_closed',
    memberVy: 'member_vy_sealed_closed',
    reason: 'CRM Wave J4 (#13111, graduated from Step 0 #13118) privacy-fenced sales rep synced email log: closed to all mcp_* kinds by mcp_sealed_closed and to member_vy by member_vy_sealed_closed, with agent_write_guard.',
  },
  'ludy_crm.rep_mailbox_proposal': {
    mcp: 'mcp_sealed_closed',
    memberVy: 'member_vy_sealed_closed',
    reason: 'CRM Wave J4 (#13111, graduated from Step 0 #13118) Dy next-step/commitment extraction proposals from synced rep emails: closed to all mcp_* kinds by mcp_sealed_closed and to member_vy by member_vy_sealed_closed, with agent_write_guard.',
  },
  'ludy_hr.candidate_email_delivery': {
    mcp: 'mcp_sealed_closed',
    memberVy: 'member_vy_sealed_closed',
    reason: 'Stage 12C candidate recruiting email delivery log (#6672): closed to all mcp_* kinds by mcp_sealed_closed and to member_vy by member_vy_sealed_closed, with agent_write_guard and revoked DELETE.',
  },
  'ludy_hr.payslip_email_delivery': {
    mcp: 'mcp_sealed_closed',
    memberVy: 'member_vy_sealed_closed',
    reason: 'Stage 10A payslip email delivery log (#2539): closed to all mcp_* kinds by mcp_sealed_closed and to member_vy by member_vy_sealed_closed, with agent_write_guard and revoked DELETE.',
  },
  'ludy_kernel.inbound_message': {
    mcp: 'mcp_sealed_closed',
    memberVy: 'member_vy_sealed_closed',
    reason: 'Closed to all mcp_* kinds by mcp_sealed_closed; closed to member_briefing by briefing_sealed_closed; closed to member_vy by member_vy_sealed_closed (#5540) with all writes blocked by agent_write_guard.',
  },
  'ludy_kernel.mail_event': {
    mcp: 'mcp_sealed_closed',
    memberVy: 'member_vy_sealed_closed',
    reason: 'Closed to all mcp_* kinds by mcp_sealed_closed; closed to member_briefing by briefing_sealed_closed; closed to member_vy by member_vy_sealed_closed (#5540) with writes blocked by agent_write_guard and revoked UPDATE/DELETE.',
  },
  'ludy_kernel.mail_message': {
    mcp: 'mcp_sealed_closed_split',
    memberVy: 'member_vy_sealed_closed',
    reason: 'Closed to all mcp_* kinds except SELECT on kernel.conversation.reply (delegated to mail_message_conversation_reply); closed to member_briefing by briefing_sealed_closed; closed to member_vy by member_vy_sealed_closed (#5540) with writes blocked by agent_write_guard and revoked DELETE.',
  },
  'ludy_kernel.mail_suppression': {
    mcp: 'mcp_sealed_closed',
    memberVy: 'member_vy_sealed_closed',
    reason: 'Closed to all mcp_* kinds by mcp_sealed_closed; closed to member_briefing by briefing_sealed_closed; closed to member_vy by member_vy_sealed_closed (#5540) with writes blocked by agent_write_guard and revoked DELETE.',
  },
  'ludy_kernel.today_mail': {
    mcp: 'mcp_sealed_closed',
    memberVy: 'own_user_policy',
    ownPolicyName: 'today_mail_own',
    reason: 'Per-user daily brief opt-in: closed to mcp_* by mcp_sealed_closed, to member_briefing by briefing_sealed_closed, and to all agent/sealed contexts (including member_vy) by today_mail_own.',
  },
  'ludy_mail.mailbox_account': {
    mcp: 'mcp_sealed_closed',
    memberVy: 'member_vy_sealed_closed',
    reason: 'Ludy Mail Slice 1 (#13414, graduated from Step 0 #13404, ADR-0071) connected private/shared mailbox accounts: closed to all mcp_* kinds by mcp_sealed_closed and to member_vy by member_vy_sealed_closed, with agent_write_guard.',
  },
  'ludy_mail.mailbox_member': {
    mcp: 'mcp_sealed_closed',
    memberVy: 'member_vy_sealed_closed',
    reason: 'Ludy Mail Slice 1 (#13414, graduated from Step 0 #13404, ADR-0071) shared mailbox memberships: closed to all mcp_* kinds by mcp_sealed_closed and to member_vy by member_vy_sealed_closed, with agent_write_guard.',
  },
  'ludy_meetings.summary_mail_preview': {
    mcp: 'mcp_sealed_closed',
    memberVy: 'member_vy_sealed_closed',
    reason: 'Post-meeting rich summary email preview (#13619, Epic #13392 Slice 3, graduated from Step 0b #13647, ADR-0049): short-lived 36h preview closed to all mcp_* kinds by mcp_sealed_closed and to member_vy by member_vy_sealed_closed, with agent_write_guard and SELECT-only ludy_tenant grants.',
  },
  'ludy_meetings.summary_mail_setting': {
    mcp: 'mcp_sealed_closed',
    memberVy: 'member_vy_sealed_closed',
    reason: 'Post-meeting summary email internal-attendee opt-in (#13619, Epic #13392 Slice 3, graduated from Step 0b #13647): per-recorder setting closed to all mcp_* kinds by mcp_sealed_closed, to member_vy by member_vy_sealed_closed, and to non-owners by summary_mail_setting_own, with agent_write_guard.',
  },
  'ludy_social.digest_week': {
    mcp: 'open_non_pii',
    memberVy: 'open_non_pii',
    allowedColumns: ['id', 'iso_week', 'org_id', 'sent_at'],
    reason: 'Non-PII org-level ISO-week send marker (org_id, id, iso_week, sent_at only; zero addresses, subjects, bodies or user ids); UPDATE/DELETE revoked from ludy_tenant and writes blocked by agent_write_guard.',
  },
  'ludy_social.notification_mail_off': {
    mcp: 'own_user_policy',
    memberVy: 'own_user_policy',
    ownPolicyName: 'own_notification_mail_off',
    reason: 'Per-user email preference: closed to all agent and sealed contexts (mcp_*, member_vy, member_briefing, org_chart) by own_notification_mail_off (requires ctx_user_id() or system ctx_agent_id() IS NULL), with UPDATE revoked and writes blocked by agent_write_guard.',
  },
};

// Step 0 pre-registrations (docs/security/invariant-suite.md): tables expected in upcoming migrations so
// `Invariant suite (from base)` stays green while Step 2 lands, then promote into TENANT_READABLE_MAIL_RATCHET.
// Every entry must cite an issue (#NNN) in `reason` and carry a YYYY-MM-DD `expires` date (expired entries fail CI).
const PENDING_TENANT_READABLE_MAIL_RATCHET: Record<string, TenantMailRatchetEntry & { readonly expires: string }> = {
  // #13111 (Wave J4, graduated from Step 0 #13118): ludy_crm.rep_mailbox_connection, rep_mailbox_message, and rep_mailbox_proposal graduated to TENANT_READABLE_MAIL_RATCHET above.
  // #13414 (Ludy Mail Slice 1, graduated from Step 0 #13404): ludy_mail.mailbox_account and ludy_mail.mailbox_member graduated to TENANT_READABLE_MAIL_RATCHET above.
  // #13619 (Epic #13392 Slice 3, graduated from Step 0b #13647 / main Step 0 #13689): ludy_meetings.summary_mail_preview and ludy_meetings.summary_mail_setting graduated to TENANT_READABLE_MAIL_RATCHET above.
};

// Definer-only mail/inbound machinery tables where ludy_tenant and PUBLIC must hold zero table privileges.
const INTERNAL_MAIL_RATCHET: Record<string, string> = {
  'ludy_crm.rep_mailbox_credential': 'CRM Wave J4 (#13111, graduated from Step 0 #13118) sealed OAuth tokens for rep Gmail/Microsoft 365 mailboxes; RLS enabled with no policies, definer-only (zero ludy_tenant/PUBLIC privileges).',
  'ludy_kernel.auth_email_send': 'Global Auth email SHA-256 rate-limit bucket; RLS enabled with no policies, definer-only.',
  'ludy_kernel.conversation_inbound_first_seen': 'Webhook replay deduplication keys; RLS enabled with no policies, definer-only.',
  'ludy_kernel.conversation_inbound_pending': 'Pending inbound conversation webhook queue; RLS enabled with no policies, definer-only.',
  'ludy_kernel.inbound_address': 'Append-only inbound token ledger; ludy_tenant revoked, definer-only (ludy_definer_tenant).',
  'ludy_kernel.inbound_drop': 'Retired-token drop counters; RLS enabled with no policies, definer-only.',
  'ludy_kernel.inbound_pending': 'Pending inbound raw email queue; RLS enabled with no policies, definer-only.',
  'ludy_kernel.mail_event_pending': 'Pending mail provider event queue; RLS enabled with no policies, definer-only.',
  'ludy_kernel.mail_hash_key': 'HMAC key material for mail_address_hash; RLS enabled with no policies, definer-only.',
  'ludy_mail.mailbox_credential': 'Ludy Mail Slice 1 (#13414, graduated from Step 0 #13404, ADR-0071) CredentialBroker-sealed Gmail/Outlook OAuth and IMAP/SMTP credentials per mailbox; RLS enabled with no policies, definer-only (zero ludy_tenant/PUBLIC privileges).',
};

// Step 0 pre-registrations for upcoming definer-only mail tables (promoted into INTERNAL_MAIL_RATCHET in Step 1).
const PENDING_INTERNAL_MAIL_RATCHET: Record<string, { readonly reason: string; readonly expires: string }> = {
  // #13111 (Wave J4, graduated from Step 0 #13118): ludy_crm.rep_mailbox_credential graduated to INTERNAL_MAIL_RATCHET above.
  // #13414 (Ludy Mail Slice 1, graduated from Step 0 #13404): ludy_mail.mailbox_credential graduated to INTERNAL_MAIL_RATCHET above.
};

suite('the mail tables are closed to the sealed contexts of an MCP grant (#3956)', () => {
  const dbName = `ludy_test_mcp_mail_closed_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  const pools: pg.Pool[] = [];
  let orgA = '';
  let orgB = '';
  const users: Record<string, string> = {};
  // The ids of the seeded rows by table and org key.
  const seeded: Record<string, string[]> = {};
  const orgChartAgents: Record<string, string> = {};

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

  type Sealed = Record<string, unknown>;
  const roleOf = (who: string): string => (who === 'viewer' ? 'viewer' : who === 'plain' ? 'member' : who === 'admin' ? 'admin' : 'owner');
  const sealedBase = (org: string): Sealed => ({ v: 1, org, actor: 'agent', user: null, role: 'admin', agent: randomUUID(), run: null, position: null, module: 'kernel', max_risk: 'R0', tainted: true, le_scope: ['*'], flags: [] });
  const company = (org: string, leScope: string[] = ['*']): Sealed => ({ ...sealedBase(org), le_scope: leScope, kind: 'mcp_company', grantor: users.admin });
  const member = (org: string, who: string): Sealed => ({ ...sealedBase(org), role: 'member', kind: 'mcp_member', member: users[who] });
  // The write kinds of the other MCP entries, and a kind that does not exist yet: all of them are of the `mcp_` family.
  const family = (org: string, kind: string): Sealed => ({ ...sealedBase(org), kind, grantor: users.admin });
  // Member Vy background context (ADR-0049): sealed kind 'member_vy' (not covered by the 'mcp_' prefix).
  const memberVy = (org: string, who: string): Sealed => ({
    ...sealedBase(org),
    role: roleOf(who),
    run: randomUUID(),
    module: 'notes',
    max_risk: 'R1',
    tainted: true,
    kind: 'member_vy',
    member: users[who],
  });
  const person = (org: string, who: string): Sealed => ({ v: 1, org, actor: 'user', user: users[who], role: roleOf(who), le_scope: ['*'], flags: [] });
  // An org-chart agent: an agent actor backed by a real active org_chart agent row, with a run and no sealed kind (#2302 step 1).
  const orgChartAgent = (org: string): Sealed => {
    const agent = orgChartAgents[org];
    if (!agent) throw new Error(`missing org_chart agent for ${org}`);
    return { v: 1, org, actor: 'agent', user: null, role: 'member', agent, run: randomUUID(), position: null, module: 'kernel', max_risk: 'R0', tainted: false, le_scope: ['*'], flags: [] };
  };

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
  const idsOf = (ctx: Sealed, table: string) => asSealed(ctx, async (c) => (await c.query<{ id: string }>(`SELECT id FROM ${table}`)).rows.map((r) => r.id).sort());
  const countOf = (ctx: Sealed, table: string) => asSealed(ctx, async (c) => (await c.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`)).rows[0]?.n ?? -1);
  const want = (table: string, org: 'a' | 'b'): string[] => [...(seeded[`${table}:${org}`] ?? [])].sort();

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
    const runtime = new Runtime(db, { manifests: TEST_MANIFESTS }).register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) });
    for (const key of ['owner', 'admin', 'plain', 'viewer', 'foreign']) {
      users[key] = await upsertIdentity(db, { issuer: 'mcp-mail-closed', subject: key, email: `${key}@mcp-mail-closed.test`, name: key });
    }
    const asUser = (who: string): UserActor => ({ type: 'user', userId: users[who] as string, aal: 'aal1' });
    orgA = (await createOrg(runtime, asUser('owner'), 'Org A')).orgId;
    orgB = (await createOrg(runtime, asUser('foreign'), 'Org B')).orgId;
    for (const [who, role] of [['admin', 'admin'], ['plain', 'member'], ['viewer', 'viewer']] as const) {
      await sqlAdmin(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, $3)`, [orgA, users[who], role]);
    }
    const keep = (table: string, org: 'a' | 'b', id: string) => (seeded[`${table}:${org}`] ??= []).push(id);
    for (const [key, org, owner] of [['a', orgA, users.owner], ['b', orgB, users.foreign]] as const) {
      const agentId = randomUUID();
      await admin(async (c) => {
        await c.query('BEGIN');
        await c.query('SET LOCAL session_replication_role = replica');
        await c.query(
          `INSERT INTO ludy_kernel.agent (org_id, id, template_key, display_name, created_by, kind, status)
           VALUES ($1, $2, 'finance.chief_accountant', 'Ly', $3, 'org_chart', 'active')`,
          [org, agentId, owner],
        );
        await c.query('COMMIT');
      });
      orgChartAgents[org] = agentId;
      // Two mail rows of an org: one any command wrote, and the reply row of a conversation thread (the one #3941 let a grant read through its thread).
      const mail = randomUUID();
      await sqlAdmin(
        `INSERT INTO ludy_kernel.mail_message (org_id, id, stream, source, template_key, to_address, to_hash, subject, message_id_header)
         VALUES ($1, $2, 'transactional', 'kernel.invite', 'kernel.invite', $3, $4, 'BÍ MẬT-3956', $5)`,
        [org, mail, `khach-${key}@mcp-mail-closed.test`, 'a'.repeat(64), `<${randomUUID()}@mcp-mail-closed.test>`],
      );
      const channel = randomUUID();
      await sqlAdmin(`INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by) VALUES ($1, $2, 'facebook_page', $3, 'Trang', $4)`, [org, channel, `ext-${key}`, owner]);
      keep('ludy_kernel.mail_message', key, mail);
      // The reply row of an email thread and of a comment thread: a member without direct-message rights reads the second thread, not the first, and the reply row follows.
      for (const [short, kind] of [['email', 'email'], ['comment', 'comment_thread']] as const) {
        const reply = randomUUID();
        const identity = randomUUID();
        const conversation = randomUUID();
        const message = randomUUID();
        await sqlAdmin(`INSERT INTO ludy_kernel.conversation_identity (org_id, id, provider, external_user_id, display_name) VALUES ($1, $2, 'facebook', $3, 'Khách')`, [org, identity, `u-${key}-${short}`]);
        await sqlAdmin(`INSERT INTO ludy_kernel.conversation (org_id, id, channel_connection_id, kind, external_thread_id, identity_id, last_seq) VALUES ($1, $2, $3, $4, $5, $6, 1)`, [org, conversation, channel, kind, `t-${key}-${short}`, identity]);
        await sqlAdmin(
          `INSERT INTO ludy_kernel.conversation_message (org_id, id, conversation_id, channel_connection_id, kind, seq, direction, sent_at, author_kind, body, tainted) VALUES ($1, $2, $3, $4, $5, 1, 'in', now(), 'contact', 'BÍ MẬT-3956', true)`,
          [org, message, conversation, channel, kind],
        );
        await sqlAdmin(
          `INSERT INTO ludy_kernel.mail_message (org_id, id, stream, source, source_id, template_key, to_address, to_hash, subject, message_id_header)
           VALUES ($1, $2, 'transactional', 'kernel.conversation.reply', $3, 'kernel.conversation_reply', $4, $5, 'BÍ MẬT-3956', $6)`,
          [org, reply, message, `khach-${key}@mcp-mail-closed.test`, 'b'.repeat(64), `<${randomUUID()}@mcp-mail-closed.test>`],
        );
        keep('ludy_kernel.mail_message', key, reply);
        (seeded[`reply:${key}:${short}`] ??= []).push(reply);
      }
      const event = randomUUID();
      await sqlAdmin(`INSERT INTO ludy_kernel.mail_event (org_id, id, message_id, provider, provider_event_id, kind, occurred_at) VALUES ($1, $2, $3, 'test', $4, 'delivered', now())`, [org, event, mail, `ev-${key}`]);
      keep('ludy_kernel.mail_event', key, event);
      const suppression = randomUUID();
      await sqlAdmin(`INSERT INTO ludy_kernel.mail_suppression (org_id, id, to_hash, scope, reason) VALUES ($1, $2, $3, 'all', 'manual')`, [org, suppression, 'c'.repeat(64)]);
      keep('ludy_kernel.mail_suppression', key, suppression);
      const inbound = randomUUID();
      await sqlAdmin(`INSERT INTO ludy_kernel.inbound_message (org_id, id, message_id, from_address, subject, body_text) VALUES ($1, $2, $3, $4, 'BÍ MẬT-3956', 'BÍ MẬT-3956')`, [org, inbound, `<${randomUUID()}@mcp-mail-closed.test>`, `khach-${key}@mcp-mail-closed.test`]);
      keep('ludy_kernel.inbound_message', key, inbound);
      const today = randomUUID();
      await sqlAdmin(`INSERT INTO ludy_kernel.today_mail (org_id, id, user_id) VALUES ($1, $2, $3)`, [org, today, owner]);
      keep('ludy_kernel.today_mail', key, today);
      const mailOff = randomUUID();
      await sqlAdmin(`INSERT INTO ludy_social.notification_mail_off (org_id, id, user_id) VALUES ($1, $2, $3)`, [org, mailOff, owner]);
      keep('ludy_social.notification_mail_off', key, mailOff);
    }
  }, 300_000);

  afterAll(async () => {
    for (const pool of pools) await pool.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('has rows in every mail table of both orgs, so "reads none" is not a table that is empty', async () => {
    for (const table of MAIL_TABLES) {
      expect(want(table, 'a').length, table).toBeGreaterThan(0);
      expect(await sqlAdmin<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`).then((r) => r.rows[0]?.n), table).toBe(want(table, 'a').length + want(table, 'b').length);
    }
  });

  // The only mail rows a sealed grant may read: the reply rows of the threads it may read (mail_message_conversation_reply follows the thread's own message).
  const READS = ['ludy_kernel.mail_message'];
  const replyOf = (...keys: string[]) => keys.map((k) => seeded[`reply:${k}`]?.[0] as string).sort();
  const visible = async (ctx: Sealed, table: string) => (READS.includes(table) ? idsOf(ctx, table) : countOf(ctx, table).then((n) => (n === 0 ? [] : [`${n} rows`])));

  it('reads no mail row in a sealed company context, whole-org or entity-scoped, in any org, but the reply rows of the threads it reads', async () => {
    for (const table of MAIL_TABLES) {
      const own = table === 'ludy_kernel.mail_message' ? replyOf('a:email', 'a:comment') : [];
      expect(await visible(company(orgA), table), `${table} (company, whole org)`).toEqual(own);
      expect(await visible(company(orgB), table), `${table} (company B)`).toEqual(table === 'ludy_kernel.mail_message' ? replyOf('b:email', 'b:comment') : []);
      expect(await visible(company(orgA, ['00000000-0000-0000-0000-000000000001']), table), `${table} (company, entity scope)`).toEqual([]);
    }
  });

  it('reads no non-reply mail row in a sealed member context of any role, and only the reply rows of the threads its member may read', async () => {
    const reads: Record<string, string[]> = {
      owner: replyOf('a:email', 'a:comment'),
      admin: replyOf('a:email', 'a:comment'),
      // A member without `kernel.conversation.direct.read` reads comment threads, not email: the reply row of the email thread is not theirs.
      plain: replyOf('a:comment'),
      viewer: replyOf('a:comment'),
    };
    for (const table of MAIL_TABLES) {
      for (const who of ['owner', 'admin', 'plain', 'viewer']) {
        expect(await visible(member(orgA, who), table), `${table} (member ${who})`).toEqual(table === 'ludy_kernel.mail_message' ? reads[who] : []);
      }
    }
    // The non-reply mail row of the org is read by no grant at all.
    for (const ctx of [company(orgA), member(orgA, 'owner'), member(orgA, 'admin')]) {
      expect(await asSealed(ctx, async (c) => (await c.query(`SELECT 1 FROM ludy_kernel.mail_message WHERE source <> 'kernel.conversation.reply'`)).rowCount), String(ctx.kind)).toBe(0);
    }
  });

  it('reads no reply row of a thread it may not read: a member without direct-message rights, a viewer and a context that is no grant of a company or member read none of the email thread\'s reply', async () => {
    const email = replyOf('a:email');
    expect(await idsOf(member(orgA, 'plain'), 'ludy_kernel.mail_message')).not.toContain(email[0]);
    expect(await idsOf(member(orgA, 'viewer'), 'ludy_kernel.mail_message')).not.toContain(email[0]);
    // The thread the reply belongs to is not readable for them either: the reply row follows the thread, not the other way round.
    for (const who of ['plain', 'viewer']) {
      expect(await asSealed(member(orgA, who), async (c) => (await c.query(`SELECT 1 FROM ludy_kernel.conversation_message WHERE kind = 'email'`)).rowCount), who).toBe(0);
    }
    // The other kinds of the family read at most what their own conversation rights open (the Engage write contexts read the threads they act on): never a non-reply mail row, and never a reply row
    // beyond the reply rows of org A, and a kind with no conversation read (draft, proposal, a kind not yet invented) reads none.
    const replies = replyOf('a:email', 'a:comment');
    for (const kind of ['mcp_company_draft', 'mcp_company_proposal', 'mcp_engage_write', 'mcp_ads_draft', 'mcp_not_yet_invented']) {
      const got = await idsOf(family(orgA, kind), 'ludy_kernel.mail_message');
      expect(got.filter((id) => !replies.includes(id)), `${kind}: no mail row but a reply row`).toEqual([]);
    }
    for (const kind of ['mcp_company_draft', 'mcp_company_proposal', 'mcp_not_yet_invented']) {
      expect(await idsOf(family(orgA, kind), 'ludy_kernel.mail_message'), kind).toEqual([]);
    }
    // The four other tables are closed to every kind of the family, the Engage write kinds included.
    for (const kind of ['mcp_company_draft', 'mcp_company_proposal', 'mcp_engage_write', 'mcp_ads_draft', 'mcp_not_yet_invented']) {
      for (const table of MAIL_TABLES.filter((t) => t !== 'ludy_kernel.mail_message')) expect(await countOf(family(orgA, kind), table), `${table} (${kind})`).toBe(0);
    }
  });

  it('applies the exact member_vy read closure rules (not covered by the mcp_ prefix): all mail tables and reply rows are closed', async () => {
    for (const who of ['owner', 'admin', 'plain', 'viewer']) {
      const ctx = memberVy(orgA, who);
      expect(await idsOf(ctx, 'ludy_kernel.today_mail'), `today_mail (member_vy ${who})`).toEqual([]);
      expect(await idsOf(ctx, 'ludy_social.notification_mail_off'), `notification_mail_off (member_vy ${who})`).toEqual([]);
      expect(await idsOf(ctx, 'ludy_kernel.mail_message'), `mail_message (member_vy ${who})`).toEqual([]);
      expect(await asSealed(ctx, async (c) => (await c.query(`SELECT 1 FROM ludy_kernel.mail_message WHERE source = 'kernel.conversation.reply'`)).rowCount), `mail_message reply (member_vy ${who})`).toBe(0);
      expect(await idsOf(ctx, 'ludy_kernel.mail_event'), `mail_event (member_vy ${who})`).toEqual([]);
      expect(await idsOf(ctx, 'ludy_kernel.mail_suppression'), `mail_suppression (member_vy ${who})`).toEqual([]);
      expect(await idsOf(ctx, 'ludy_kernel.inbound_message'), `inbound_message (member_vy ${who})`).toEqual([]);
    }
  });

  it('writes no mail row: sealed MCP and member_vy contexts are refused with 42501 or filter to 0 rows, while every valid statement succeeds for a person of the org', async () => {
    const before = await sqlAdmin<{ status: string }>(`SELECT status FROM ludy_kernel.mail_message ORDER BY id`);
    type WriteOutcome = { ok: true; rowCount: number } | { ok: false; code: string; message: string };
    const runAttempt = (ctx: Sealed, text: string, params: unknown[]): Promise<WriteOutcome> =>
      asSealed(ctx, async (c) => {
        try {
          const r = await c.query(text, params);
          return { ok: true as const, rowCount: r.rowCount ?? 0 };
        } catch (err) {
          const pgErr = err as { code?: string; message?: string };
          return { ok: false as const, code: pgErr.code ?? '', message: pgErr.message ?? '' };
        }
      });

    type WriteProbe = {
      readonly label: string;
      readonly sql: string;
      readonly params: unknown[];
      readonly personWho: 'owner' | 'admin';
      readonly personMinRows: number;
      readonly mcpOutcome: '42501' | 'zero';
      readonly memberVyOutcome: '42501' | 'zero';
    };

    const probes: readonly WriteProbe[] = [
      {
        label: 'insert mail_message (invite)',
        sql: `INSERT INTO ludy_kernel.mail_message (org_id, stream, source, template_key, to_address, to_hash, message_id_header) VALUES ($1, 'transactional', 'kernel.invite', 'kernel.invite', 'x@y.test', '${'d'.repeat(64)}', '<x@y.test>')`,
        params: [orgA],
        personWho: 'owner',
        personMinRows: 1,
        mcpOutcome: '42501',
        memberVyOutcome: '42501',
      },
      {
        label: 'update mail_message (org rows)',
        sql: `UPDATE ludy_kernel.mail_message SET status = 'failed' WHERE org_id = $1`,
        params: [orgA],
        personWho: 'owner',
        personMinRows: 1,
        mcpOutcome: 'zero',
        memberVyOutcome: 'zero',
      },
      {
        label: 'delete today_mail (own row)',
        sql: `DELETE FROM ludy_kernel.today_mail WHERE org_id = $1`,
        params: [orgA],
        personWho: 'owner',
        personMinRows: 1,
        mcpOutcome: 'zero',
        memberVyOutcome: 'zero',
      },
      {
        // The reply row of a thread the grant reads is readable, but never writable: the exception is for the read alone.
        label: 'update mail_message (conversation reply rows)',
        sql: `UPDATE ludy_kernel.mail_message SET status = 'failed' WHERE org_id = $1 AND source = 'kernel.conversation.reply'`,
        params: [orgA],
        personWho: 'owner',
        personMinRows: 1,
        mcpOutcome: 'zero',
        memberVyOutcome: 'zero',
      },
      {
        label: 'insert mail_message (conversation reply via conversation_message)',
        sql: `INSERT INTO ludy_kernel.mail_message (org_id, stream, source, source_id, template_key, to_address, to_hash, message_id_header) SELECT $1, 'transactional', 'kernel.conversation.reply', m.id, 'kernel.conversation_reply', 'x@y.test', '${'d'.repeat(64)}', '<r@y.test>' FROM ludy_kernel.conversation_message m WHERE m.org_id = $1 LIMIT 1`,
        params: [orgA],
        personWho: 'owner',
        personMinRows: 1,
        mcpOutcome: '42501',
        memberVyOutcome: 'zero',
      },
      {
        label: 'insert mail_suppression',
        sql: `INSERT INTO ludy_kernel.mail_suppression (org_id, to_hash, scope, reason) VALUES ($1, '${'e'.repeat(64)}', 'all', 'manual')`,
        params: [orgA],
        personWho: 'owner',
        personMinRows: 1,
        mcpOutcome: '42501',
        memberVyOutcome: '42501',
      },
      {
        label: 'update mail_suppression (lift)',
        sql: `UPDATE ludy_kernel.mail_suppression SET lifted_at = now(), lifted_by = '${users.owner}', lift_reason = 'x' WHERE org_id = $1`,
        params: [orgA],
        personWho: 'owner',
        personMinRows: 1,
        mcpOutcome: 'zero',
        memberVyOutcome: 'zero',
      },
      {
        label: 'insert inbound_message',
        sql: `INSERT INTO ludy_kernel.inbound_message (org_id, message_id) VALUES ($1, '<x@y.test>')`,
        params: [orgA],
        personWho: 'owner',
        personMinRows: 1,
        mcpOutcome: '42501',
        memberVyOutcome: '42501',
      },
      {
        label: 'delete inbound_message',
        sql: `DELETE FROM ludy_kernel.inbound_message WHERE org_id = $1`,
        params: [orgA],
        personWho: 'owner',
        personMinRows: 1,
        mcpOutcome: 'zero',
        memberVyOutcome: 'zero',
      },
      {
        label: 'insert today_mail',
        sql: `INSERT INTO ludy_kernel.today_mail (org_id, user_id) VALUES ($1, $2)`,
        params: [orgA, users.admin],
        personWho: 'admin',
        personMinRows: 1,
        mcpOutcome: '42501',
        memberVyOutcome: '42501',
      },
      {
        label: 'insert notification_mail_off',
        sql: `INSERT INTO ludy_social.notification_mail_off (org_id, user_id) VALUES ($1, $2)`,
        params: [orgA, users.admin],
        personWho: 'admin',
        personMinRows: 1,
        mcpOutcome: '42501',
        memberVyOutcome: '42501',
      },
      {
        label: 'delete notification_mail_off (own row)',
        sql: `DELETE FROM ludy_social.notification_mail_off WHERE org_id = $1`,
        params: [orgA],
        personWho: 'owner',
        personMinRows: 1,
        mcpOutcome: 'zero',
        memberVyOutcome: 'zero',
      },
    ];

    const assertBlocked = (res: WriteOutcome, expected: '42501' | 'zero', tag: string) => {
      if (expected === '42501') {
        expect(res, tag).toMatchObject({ ok: false, code: '42501', message: /AGENT_FORBIDDEN/ });
      } else {
        expect(res, tag).toEqual({ ok: true, rowCount: 0 });
      }
    };

    for (const probe of probes) {
      for (const ctx of [company(orgA), member(orgA, probe.personWho), family(orgA, 'mcp_engage_write')]) {
        assertBlocked(await runAttempt(ctx, probe.sql, probe.params), probe.mcpOutcome, `${String(ctx.kind)}: ${probe.label}`);
      }
      assertBlocked(await runAttempt(memberVy(orgA, probe.personWho), probe.sql, probe.params), probe.memberVyOutcome, `member_vy: ${probe.label}`);
      // Positive person control: the exact same statement succeeds when executed by an org person in ludy_tenant.
      const ctrl = await runAttempt(person(orgA, probe.personWho), probe.sql, probe.params);
      expect(ctrl.ok, `person (${probe.personWho}) control: ${probe.label}: ${ctrl.ok ? '' : ctrl.message}`).toBe(true);
      if (ctrl.ok) {
        expect(ctrl.rowCount, `person (${probe.personWho}) rowCount: ${probe.label}`).toBeGreaterThanOrEqual(probe.personMinRows);
      }
    }

    // DELETE on ludy_kernel.mail_message is revoked from ludy_tenant at the privilege level (person gets 42501 permission denied too),
    // while mcp_sealed_closed_delete still sits on mail_message as defense-in-depth (verified in the ratchet below).
    for (const ctx of [company(orgA), member(orgA, 'owner'), family(orgA, 'mcp_engage_write'), memberVy(orgA, 'owner'), person(orgA, 'owner')]) {
      const delMail = await runAttempt(ctx, `DELETE FROM ludy_kernel.mail_message WHERE org_id = $1`, [orgA]);
      expect(delMail, `${String(ctx.kind ?? ctx.actor)}: delete mail_message`).toMatchObject({ ok: false, code: '42501', message: /permission denied/ });
    }

    expect((await sqlAdmin<{ status: string }>(`SELECT status FROM ludy_kernel.mail_message ORDER BY id`)).rows).toEqual(before.rows);
    expect(await sqlAdmin<{ n: number }>(`SELECT count(*)::int AS n FROM ludy_kernel.mail_suppression WHERE lifted_at IS NOT NULL`).then((r) => r.rows[0]?.n)).toBe(0);
    expect(await sqlAdmin<{ n: number }>(`SELECT count(*)::int AS n FROM ludy_kernel.today_mail`).then((r) => r.rows[0]?.n)).toBe(2);
    expect(await sqlAdmin<{ n: number }>(`SELECT count(*)::int AS n FROM ludy_social.notification_mail_off`).then((r) => r.rows[0]?.n)).toBe(2);
  });

  it('changes nothing for anyone else: a person reads the org\'s mail rows (their own on today_mail and notification_mail_off) and no other org\'s, and an org-chart agent keeps its read', async () => {
    for (const table of MAIL_TABLES) {
      // today_mail and notification_mail_off have their own rules for a person (own row) and for an agent actor (none): the other four follow the org.
      const own = table === 'ludy_kernel.today_mail' || table === 'ludy_social.notification_mail_off';
      expect(await idsOf(person(orgA, 'owner'), table), `${table} (owner of A)`).toEqual(want(table, 'a'));
      expect(await idsOf(person(orgB, 'foreign'), table), `${table} (owner of B)`).toEqual(want(table, 'b'));
      if (own) {
        expect(await idsOf(person(orgA, 'admin'), table), `${table} (admin of A reads none of owner row)`).toEqual([]);
        expect(await idsOf(orgChartAgent(orgA), table), `${table} (org-chart agent)`).toEqual([]);
      } else {
        // The reply row of a thread follows the thread's message (mail_message_conversation_reply), which an org-chart agent does not read: that is the rule from before this migration, not a new one.
        expect(await idsOf(orgChartAgent(orgA), table), `${table} (org-chart agent)`).toEqual(want(table, 'a').filter((id) => !replyOf('a:email', 'a:comment').includes(id)));
      }
    }
    // The reply row follows its thread for a person, as before (mail_message_conversation_reply).
    expect(await asSealed(person(orgA, 'owner'), async (c) => (await c.query(`SELECT 1 FROM ludy_kernel.mail_message WHERE source = 'kernel.conversation.reply'`)).rowCount)).toBe(2);
  });

  it('closes the real entries as the API and worker logins: MCP entries read only reply rows, and enter_member_vy_context follows the member_vy closure', async () => {
    await sqlAdmin(`UPDATE ludy_kernel.tenant SET mcp_member_grants = true WHERE org_id = $1`, [orgA]);
    const grant = async (who: string, kind: 'company' | 'member') => {
      const id = randomUUID();
      await sqlAdmin(
        `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
         VALUES ($1, $2, $3, $4, 'Test client', 'client.example.com', ARRAY['ludy.read'], $5, now(), now() + interval '30 days', $3, $6, $7)`,
        [orgA, id, users[who], `client-${id}`, `oauth-${id}`, kind, kind === 'member' ? users[who] : null],
      );
      return id;
    };
    const app = new URL(adminUrl);
    app.username = dbIds ? dbIds.roleName('ludy_app') : 'ludy_app';
    app.password = 'test-app-pw';
    const worker = new URL(adminUrl);
    worker.username = dbIds ? dbIds.roleName('ludy_worker') : 'ludy_worker';
    worker.password = 'test-worker-pw';
    const through = async (connUrl: URL, fnSql: string, params: unknown[]) => {
      const c = createDbClient({ connectionString: connUrl.toString() }, dbIds);
      await c.connect();
      try {
        await c.query('BEGIN');
        await c.query(fnSql, params);
        await c.query('SET LOCAL ROLE ludy_tenant');
        const counts: Record<string, number> = {};
        for (const table of MAIL_TABLES) counts[table] = (await c.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`)).rows[0]?.n ?? -1;
        const conversations = (await c.query<{ n: number }>(`SELECT count(*)::int AS n FROM ludy_kernel.conversation`)).rows[0]?.n ?? -1;
        return { counts, conversations };
      } finally {
        await c.query('ROLLBACK').catch(() => undefined);
        await c.end();
      }
    };
    // The two reply rows of org A's threads (the email and the comment thread) are the only mail a company grant, or the member grant of its owner, reads.
    const none = Object.fromEntries(MAIL_TABLES.map((t) => [t, t === 'ludy_kernel.mail_message' ? 2 : 0]));
    const companyRun = await through(app, `SELECT ludy_kernel.enter_mcp_company_context($1::uuid, $2::uuid)`, [orgA, await grant('admin', 'company')]);
    expect(companyRun.counts).toEqual(none);
    expect(companyRun.conversations, 'the conversation read of #3941 is untouched').toBeGreaterThan(0);
    const memberRun = await through(app, `SELECT ludy_kernel.enter_mcp_member_context($1::uuid, $2::uuid)`, [orgA, await grant('owner', 'member')]);
    expect(memberRun.counts).toEqual(none);
    expect(memberRun.conversations, 'the conversation read of #3941 is untouched').toBeGreaterThan(0);

    // Real member_vy entry as ludy_worker: closed on all six mail tables (four org mail tables by member_vy_sealed_closed, two per-user tables by own_user_policy).
    const vyAgent = randomUUID();
    const vyRun = randomUUID();
    await admin(async (c) => {
      const feat = await aiRunFeature(c);
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(
        `INSERT INTO ludy_kernel.agent (org_id, id, template_key, display_name, kind, member_user_id, created_by)
         VALUES ($1, $2, 'kernel.member_vy', 'Vy owner', 'member_vy', $3, $3)`,
        [orgA, vyAgent, users.owner],
      );
      await c.query(
        `INSERT INTO ludy_kernel.ai_run (org_id, id, agent_id, module, status, started_at, expires_at${feat.cols})
         VALUES ($1, $2, $3, 'notes', 'running', now(), now() + interval '1 hour'${feat.vals})`,
        [orgA, vyRun, vyAgent],
      );
      await c.query('COMMIT');
    });
    const memberVyRun = await through(worker, `SELECT ludy_kernel.enter_member_vy_context($1::uuid, $2::uuid, $3::uuid)`, [orgA, vyAgent, vyRun]);
    expect(memberVyRun.counts).toEqual({
      'ludy_kernel.mail_message': 0,
      'ludy_kernel.mail_event': 0,
      'ludy_kernel.mail_suppression': 0,
      'ludy_kernel.inbound_message': 0,
      'ludy_kernel.today_mail': 0,
      'ludy_social.notification_mail_off': 0,
    });
    expect(memberVyRun.conversations, 'member_vy reads zero conversations').toBe(0);
  });

  it('is a ratchet across all non-system schemas: every mail-like table has an explicit MCP and member_vy closure decision', async () => {
    const discovered = await sqlAdmin<{ t: string; canSelect: boolean; rls: boolean }>(
      `SELECT format('%I.%I', s.nspname, c.relname)::text AS t,
              has_table_privilege('ludy_tenant', c.oid, 'SELECT') AS "canSelect",
              c.relrowsecurity AS rls
       FROM pg_class c
       JOIN pg_namespace s ON s.oid = c.relnamespace
       WHERE s.nspname NOT IN ('pg_catalog', 'information_schema', 'auth', 'public', 'extensions', 'supabase_migrations')
         AND s.nspname NOT LIKE 'pg\\_%'
         AND c.relkind IN ('r', 'p')
         AND c.relname ~ '(mail|inbound|digest)'
       ORDER BY 1`,
    );

    const tenantReadable = discovered.rows.filter((r) => r.canSelect).map((r) => r.t).sort();
    const internalOnly = discovered.rows.filter((r) => !r.canSelect).map((r) => r.t).sort();

    const today = new Date().toISOString().slice(0, 10);
    for (const [table, entry] of Object.entries(PENDING_TENANT_READABLE_MAIL_RATCHET)) {
      expect(table in TENANT_READABLE_MAIL_RATCHET, `PENDING_TENANT_READABLE_MAIL_RATCHET duplicates TENANT_READABLE_MAIL_RATCHET: ${table}`).toBe(false);
      expect(entry.reason, `PENDING_TENANT_READABLE_MAIL_RATCHET ${table} reason must cite a GitHub issue (#NNN)`).toMatch(/#\d+/);
      expect(entry.expires, `PENDING_TENANT_READABLE_MAIL_RATCHET ${table} expires must be YYYY-MM-DD`).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(entry.expires >= today, `PENDING_TENANT_READABLE_MAIL_RATCHET ${table} expired on ${entry.expires}; promote to TENANT_READABLE_MAIL_RATCHET or remove`).toBe(true);
    }

    const pendingPresent = Object.entries(PENDING_TENANT_READABLE_MAIL_RATCHET).filter(([table]) => tenantReadable.includes(table));
    const effectiveRatchet: Record<string, TenantMailRatchetEntry> = {
      ...TENANT_READABLE_MAIL_RATCHET,
      ...Object.fromEntries(pendingPresent),
    };

    expect(
      tenantReadable,
      'a tenant-readable mail-like table in any schema: close it with mcp_sealed_closed or a per-user policy, or write its explicit decision in TENANT_READABLE_MAIL_RATCHET',
    ).toEqual(Object.keys(effectiveRatchet).sort());

    for (const [table, entry] of Object.entries(PENDING_INTERNAL_MAIL_RATCHET)) {
      expect(table in INTERNAL_MAIL_RATCHET, `PENDING_INTERNAL_MAIL_RATCHET duplicates INTERNAL_MAIL_RATCHET: ${table}`).toBe(false);
      expect(entry.reason, `PENDING_INTERNAL_MAIL_RATCHET ${table} reason must cite a GitHub issue (#NNN)`).toMatch(/#\d+/);
      expect(entry.expires, `PENDING_INTERNAL_MAIL_RATCHET ${table} expires must be YYYY-MM-DD`).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(entry.expires >= today, `PENDING_INTERNAL_MAIL_RATCHET ${table} expired on ${entry.expires}; promote to INTERNAL_MAIL_RATCHET or remove`).toBe(true);
    }

    const pendingInternalPresent = Object.entries(PENDING_INTERNAL_MAIL_RATCHET).filter(([table]) => internalOnly.includes(table));
    const effectiveInternalRatchet: Record<string, string> = {
      ...INTERNAL_MAIL_RATCHET,
      ...Object.fromEntries(pendingInternalPresent.map(([table, entry]) => [table, entry.reason])),
    };

    expect(
      internalOnly,
      'an internal mail-like table: confirm it stays unreachable to ludy_tenant and PUBLIC in INTERNAL_MAIL_RATCHET',
    ).toEqual(Object.keys(effectiveInternalRatchet).sort());

    // No mail-like table may appear in member_vy_table (read or write), and every tenant-readable one must carry agent_write_guard.
    const vyCatalog = (await sqlAdmin<{ table_name: string }>(`SELECT table_name FROM ludy_kernel.member_vy_table`)).rows.map((r) => r.table_name);
    for (const table of [...tenantReadable, ...internalOnly]) {
      expect(vyCatalog, `${table} must not opt into member_vy_table`).not.toContain(table);
    }
    const vyClosedInRatchet = (
      await sqlAdmin<{ t: string }>(
        `SELECT format('%I.%I', n.nspname, c.relname)::text AS t
         FROM pg_policy p
         JOIN pg_class c ON c.oid = p.polrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE p.polname = 'member_vy_sealed_closed'
           AND n.nspname = 'ludy_kernel'
           AND c.relname = ANY($1::text[])
         ORDER BY 1`,
        [['inbound_message', 'mail_event', 'mail_message', 'mail_suppression']],
      )
    ).rows.map((r) => r.t);
    expect(
      vyClosedInRatchet,
      'every org mail table must enforce member_vy_sealed_closed',
    ).toEqual([...MEMBER_VY_CLOSED_MAIL_TABLES].sort());

    for (const [table, decision] of Object.entries(effectiveRatchet)) {
      const guardCount = await sqlAdmin<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_trigger t WHERE t.tgrelid = $1::regclass AND t.tgname = 'agent_write_guard' AND NOT t.tgisinternal`,
        [table],
      ).then((r) => r.rows[0]?.n ?? 0);
      expect(guardCount, `${table}: agent_write_guard trigger`).toBe(1);

      if (decision.mcp === 'mcp_sealed_closed' || decision.mcp === 'mcp_sealed_closed_split') {
        const { rows } = await sqlAdmin<{ n: string; permissive: boolean; cmd: string; roles: string[]; qual: string; check: string }>(
          `SELECT p.polname::text AS n, p.polpermissive AS permissive, p.polcmd::text AS cmd,
                  ARRAY(SELECT CASE WHEN o = 0 THEN 'public' ELSE pg_get_userbyid(o) END FROM unnest(p.polroles) o ORDER BY 1)::text[] AS roles,
                  coalesce(pg_get_expr(p.polqual, p.polrelid), '') AS qual, coalesce(pg_get_expr(p.polwithcheck, p.polrelid), '') AS check
           FROM pg_policy p WHERE p.polrelid = $1::regclass AND p.polname = 'mcp_sealed_closed'`,
          [table],
        );
        expect(rows.length, `${table}: one mcp_sealed_closed policy`).toBe(1);
        const p = rows[0];
        // mail_message is closed to reading except the reply row of a thread (which the reply restriction ties to the thread), and to every write: its write commands have their own policies below.
        expect([p?.permissive, p?.cmd, p?.roles], `${table}: restrictive, the tenant role`).toEqual([false, decision.mcp === 'mcp_sealed_closed_split' ? 'r' : '*', ['ludy_tenant']]);
        expect(p?.qual, `${table}: a read condition`).not.toBe('');
        for (const text of [p?.qual ?? '', ...(p?.check ? [p.check] : [])]) {
          expect(text, `${table}: reads the sealed kind by its prefix`).toMatch(/ctx_verified/);
          expect(text, `${table}: a prefix test`).toMatch(/'mcp_'/);
          expect(text, `${table}: names no kind of its own`).not.toMatch(/mcp_company|mcp_member|mcp_engage|mcp_ads|ctx_mcp_member_id|'member'/);
        }
        if (decision.mcp === 'mcp_sealed_closed_split') {
          expect(p?.qual, 'the one exception of the read').toMatch(/source = 'kernel\.conversation\.reply'::text\)? OR/);
          const writes = await sqlAdmin<{ n: string; cmd: string; qual: string; check: string }>(
            `SELECT p.polname::text AS n, p.polcmd::text AS cmd, coalesce(pg_get_expr(p.polqual, p.polrelid), '') AS qual, coalesce(pg_get_expr(p.polwithcheck, p.polrelid), '') AS check
             FROM pg_policy p WHERE p.polrelid = $1::regclass AND p.polname ~ '^mcp_sealed_closed_' AND NOT p.polpermissive ORDER BY 1`,
            [table],
          );
          expect(writes.rows.map((r) => [r.n, r.cmd]), 'one restrictive policy per write command, with no exception').toEqual([['mcp_sealed_closed_delete', 'd'], ['mcp_sealed_closed_insert', 'a'], ['mcp_sealed_closed_update', 'w']]);
          for (const w of writes.rows) {
            expect(`${w.qual} ${w.check}`, w.n).toMatch(/'mcp_'/);
            expect(`${w.qual} ${w.check}`, `${w.n}: no exception`).not.toMatch(/conversation\.reply/);
          }
        }
      }

      if (decision.memberVy === 'member_vy_sealed_closed') {
        const { rows } = await sqlAdmin<{ permissive: boolean; cmd: string; roles: string[]; qual: string; check: string }>(
          `SELECT p.polpermissive AS permissive, p.polcmd::text AS cmd,
                  ARRAY(SELECT CASE WHEN o = 0 THEN 'public' ELSE pg_get_userbyid(o) END FROM unnest(p.polroles) o ORDER BY 1)::text[] AS roles,
                  coalesce(pg_get_expr(p.polqual, p.polrelid), '') AS qual, coalesce(pg_get_expr(p.polwithcheck, p.polrelid), '') AS check
           FROM pg_policy p WHERE p.polrelid = $1::regclass AND p.polname = 'member_vy_sealed_closed'`,
          [table],
        );
        expect(rows.length, `${table}: one member_vy_sealed_closed policy`).toBe(1);
        const p = rows[0];
        expect([p?.permissive, p?.cmd, p?.roles], `${table}: restrictive FOR ALL TO ludy_tenant`).toEqual([false, '*', ['ludy_tenant']]);
        for (const text of [p?.qual ?? '', p?.check ?? '']) {
          expect(text, `${table}: must read ctx_verified() kind`).toMatch(/ctx_verified/);
          expect(text, `${table}: must reject 'member_vy'`).toMatch(/'member_vy'/);
          expect(text, `${table}: must use IS DISTINCT FROM`).toMatch(/IS DISTINCT FROM/);
          expect(text, `${table}: must not include OR bypass`).not.toMatch(/\bOR\b/i);
        }
      }

      if (decision.memberVy === 'own_user_policy') {
        expect(decision.ownPolicyName, `${table}: ownPolicyName required`).toBeTruthy();
        const { rows } = await sqlAdmin<{ permissive: boolean; cmd: string; roles: string[]; qual: string; check: string }>(
          `SELECT p.polpermissive AS permissive, p.polcmd::text AS cmd,
                  ARRAY(SELECT CASE WHEN o = 0 THEN 'public' ELSE pg_get_userbyid(o) END FROM unnest(p.polroles) o ORDER BY 1)::text[] AS roles,
                  coalesce(pg_get_expr(p.polqual, p.polrelid), '') AS qual, coalesce(pg_get_expr(p.polwithcheck, p.polrelid), '') AS check
           FROM pg_policy p WHERE p.polrelid = $1::regclass AND p.polname = $2`,
          [table, decision.ownPolicyName],
        );
        expect(rows.length, `${table}: per-user policy ${decision.ownPolicyName}`).toBe(1);
        const own = rows[0];
        expect([own?.permissive, own?.cmd, own?.roles], `${table}: restrictive FOR ALL TO ludy_tenant`).toEqual([false, '*', ['ludy_tenant']]);
        for (const text of [own?.qual ?? '', own?.check ?? '']) {
          expect(text, `${table}: must bind user_id to ctx_user_id() and admit system only with ctx_agent_id() IS NULL`).toMatch(/ctx_user_id\(\)/);
          expect(text, `${table}: must exclude agent contexts via ctx_agent_id() IS NULL`).toMatch(/ctx_agent_id\(\)[^)]*\)\s*IS NULL/);
          expect(text, `${table}: must not admit ctx_acting_user_id()`).not.toMatch(/ctx_acting_user_id/);
        }
      }

      if (decision.mcp === 'open_non_pii') {
        const cols = await sqlAdmin<{ attname: string }>(
          `SELECT a.attname::text AS attname FROM pg_attribute a
           WHERE a.attrelid = $1::regclass AND a.attnum > 0 AND NOT a.attisdropped ORDER BY 1`,
          [table],
        );
        expect(cols.rows.map((r) => r.attname), `${table}: columns must match non-PII allowlist`).toEqual(decision.allowedColumns);
        for (const priv of ['UPDATE', 'DELETE', 'TRUNCATE']) {
          const ok = await sqlAdmin<{ ok: boolean }>(`SELECT has_table_privilege('ludy_tenant', $1::regclass, $2) AS ok`, [table, priv]).then((r) => r.rows[0]?.ok);
          expect(ok, `${table}: ludy_tenant ${priv} must stay revoked`).toBe(false);
        }
      }
    }

    for (const table of Object.keys(effectiveInternalRatchet)) {
      const row = discovered.rows.find((r) => r.t === table);
      expect(row?.rls, `${table}: RLS must be enabled`).toBe(true);
      for (const role of ['ludy_tenant', 'public']) {
        for (const priv of ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) {
          const ok = await sqlAdmin<{ ok: boolean }>(`SELECT has_table_privilege($1, $2::regclass, $3) AS ok`, [role, table, priv]).then((r) => r.rows[0]?.ok);
          expect(ok, `${table}: ${role} must have zero ${priv} privilege`).toBe(false);
        }
      }
    }
  });
});
