// SPDX-License-Identifier: AGPL-3.0-only
// Company-grant workspace read invariants for Vy (`kernel.mcp.today`, `kernel.mcp.proposals`, `kernel.mcp.tasks`; #13268, ADR-0051 decision 2).
// Proves:
// - company-grant only enforcement (owner/admin with `ludy.read` succeed; member-bound grants, non-grantor roles, browser sessions, and grants without `ludy.read` are refused);
// - cross-org RLS isolation across proposals, tasks, waiting conversations, and aggregate counts;
// - private-project tasks and `member_briefing` sealed contexts are excluded from `kernel.mcp.tasks` and `kernel.mcp.today`, while task descriptions, checklists, drafts, and holder/creator user IDs are stripped;
// - raw proposal payloads, approver/author/decider user IDs, decision notes, results, and switched-off app proposals are stripped from `kernel.mcp.proposals` and `kernel.mcp.today`, while money amounts stay decimal strings;
// - waiting Inbox conversation bodies, internal notes, and drafts never leave `kernel.mcp.today`;
// - `tainted: true` is preserved on all 3 tools, strict input schemas reject unknown keys and out-of-range limits, and reads never mutate state.
// Part of the invariant suite: its fixtures are its own, and it imports package code under test, never helpers from outside test/invariant/.
// Set LUDY_TEST_ADMIN_URL or CROVE_TEST_ADMIN_URL to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import {
  createOrg,
  kernelCommands,
  kernelQueries,
  upsertIdentity,
  type McpProposals,
  type McpTasks,
  type McpToday,
} from '@ludy/kernel';
import { vietnamDayBounds, vietnamToday } from '@ludy/kernel-contract';
import { DomainError, Runtime, type UserActor } from '@ludy/kernel-runtime';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const HIDDEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const ZWSP = '\u200b';
const BEL = '\u0007';

const CANARIES = {
  proposalPayload: 'SECRET-PROPOSAL-PAYLOAD-13268',
  proposalBank: '9999-SECRET-BANK-13268',
  proposalNote: 'SECRET-DECISION-NOTE-13268',
  proposalResult: 'SECRET-RESULT-13268',
  proposalRequestInput: 'SECRET-REQUEST-INPUT-13268',
  privateTaskTitle: 'PRIVATE-PROJECT-TASK-13268',
  taskDescription: 'SECRET-TASK-DESCRIPTION-13268',
  taskChecklist: 'SECRET-TASK-CHECKLIST-13268',
  taskPendingDraft: 'SECRET-TASK-DRAFT-13268',
  taskFreeSourceRef: 'SECRET-SOURCE-REF-NOTE-13268',
  convBody: 'SECRET-CONV-MESSAGE-13268',
  convNote: 'SECRET-CONV-NOTE-13268',
  convDraft: 'SECRET-CONV-DRAFT-13268',
  disabledAppProposal: 'DISABLED-APP-PROPOSAL-13268',
  orgBProposal: 'ORG-B-PROPOSAL-13268',
  orgBTask: 'ORG-B-TASK-13268',
  orgBConvSubject: 'ORG-B-CONV-SUBJECT-13268',
};

const PROPOSAL_RESPONSE_KEYS = ['proposals', 'tainted', 'total', 'truncated'];
const PROPOSAL_ROW_KEYS = [
  'amount',
  'command',
  'coworker',
  'createdAt',
  'createdOn',
  'currency',
  'decidedOn',
  'id',
  'kind',
  'path',
  'requestedByKind',
  'state',
  'title',
];
const TASK_RESPONSE_KEYS = ['tainted', 'tasks', 'total', 'truncated'];
const TASK_ROW_KEYS = [
  'assigneePositionId',
  'assigneeTitle',
  'createdAt',
  'dueDate',
  'id',
  'kind',
  'overdue',
  'parentTaskId',
  'path',
  'sourceLink',
  'state',
  'title',
  'updatedAt',
];
const TODAY_RESPONSE_KEYS = ['conversations', 'counts', 'date', 'proposals', 'signals', 'tainted', 'tasks'];
const TODAY_COUNTS_KEYS = ['dueTodayTasks', 'openTasks', 'overdueTasks', 'pendingProposals', 'signals', 'waitingConversations'];
const TODAY_CONV_KEYS = ['channelName', 'contactName', 'id', 'kind', 'lastInboundAt', 'path', 'provider', 'replyWindowUntil', 'subject'];

suite('Vy company-grant MCP workspace reads: ludy_today, ludy_proposals_list, ludy_tasks_list (#13268)', () => {
  const dbName = `ludy_test_mcp_vy_reads_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  const pools: pg.Pool[] = [];
  let runtime: Runtime;
  let orgA = '';
  let orgB = '';
  const users = { owner: '', admin: '', member: '', viewer: '', foreign: '' };
  type RoleKey = keyof typeof users;

  // Seeded fixture IDs in Org A and Org B
  let seatOwnerA = '';
  let orgProjectA = '';
  let privateProjectA = '';
  let standaloneOverdueTaskA = '';
  let orgProjectTodayTaskA = '';
  let upcomingTaskA = '';
  let beyondUpcomingTaskA = '';
  let privateProjectTaskA = '';
  let delegatedFromPrivateTaskA = '';
  let doneTaskA = '';
  let validSourceRefId = '';
  let pendingFinanceProposalA = '';
  let pendingMcpProposalA = '';
  let pendingSystemProposalA = '';
  let pendingDisbursementBatchProposalA = '';
  let approvedProposalA = '';
  let disabledAppProposalA = '';
  let waitingConvA = '';
  let resolvedConvA = '';
  let orgBProposal = '';
  let orgBTask = '';
  let orgBConv = '';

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

  async function asSealed<T>(ctx: Record<string, unknown>, fn: (c: pg.Client) => Promise<T>): Promise<T> {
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

  let grantSeq = 0;
  async function makeGrantActor(
    org: string,
    userId: string,
    kind: 'company' | 'member',
    scopes: readonly string[] = ['ludy.read'],
    dbScopes: readonly string[] = kind === 'company' ? ['ludy.read'] : ['ludy.read', 'ludy.member.read'],
  ): Promise<UserActor> {
    const id = randomUUID();
    grantSeq += 1;
    await sqlAdmin(
      `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
       VALUES ($1, $2, $3, $4, 'Vy Test Client', 'vy.example.com', $5, $6, clock_timestamp(), now() + interval '30 days', $3, $7, $8)`,
      [org, id, userId, `vy-client-${grantSeq}-${id}`, dbScopes, `vy-oauth-${id}`, kind, kind === 'member' ? userId : null],
    );
    return {
      type: 'user',
      userId,
      aal: 'aal1',
      mcp: { grantId: id, clientId: `vy-client-${grantSeq}`, clientName: 'Vy Test Client', scopes, kind },
    };
  }

  const asMcp = async (
    who: RoleKey,
    kind: 'company' | 'member' = 'company',
    scopes: readonly string[] = ['ludy.read'],
    org = orgA,
    dbScopes?: readonly string[],
  ) => ({
    actor: await makeGrantActor(org, users[who], kind, scopes, dbScopes),
    orgId: org,
  });

  const browser = (who: RoleKey, org = orgA) => ({
    actor: { type: 'user', userId: users[who], aal: 'aal1' } as UserActor,
    orgId: org,
  });

  async function refusal(promise: Promise<unknown>): Promise<DomainError> {
    try {
      await promise;
    } catch (error) {
      expect(error).toBeInstanceOf(DomainError);
      return error as DomainError;
    }
    throw new Error('expected a refusal');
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
      commands: kernelCommands,
      queries: kernelQueries({ inboundDomain: null }),
    });

    for (const key of ['owner', 'admin', 'member', 'viewer', 'foreign'] as const) {
      users[key] = await upsertIdentity(db, {
        issuer: 'mcp-vy-workspace-reads',
        subject: key,
        email: `${key}-secret@mcp-vy-reads.test`,
        name: `Secret Person ${key}`,
      });
    }
    const asUser = (who: RoleKey): UserActor => ({ type: 'user', userId: users[who], aal: 'aal1' });
    orgA = (await createOrg(runtime, asUser('owner'), 'Org A')).orgId;
    orgB = (await createOrg(runtime, asUser('foreign'), 'Org B')).orgId;

    await sqlAdmin(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')`,
      [orgA, users.admin, users.member, users.viewer],
    );
    // Enable member grants so member-bound refusal tests exercise real grants, and switch off `ads` to prove disabled-app proposal exclusion.
    await sqlAdmin(
      `UPDATE ludy_kernel.tenant SET mcp_member_grants = true, apps_off = ARRAY['ads']::text[], base_currency = 'VND' WHERE org_id = $1`,
      [orgA],
    );

    // Seed Org A seat, org project, and private project.
    seatOwnerA = randomUUID();
    orgProjectA = randomUUID();
    privateProjectA = randomUUID();
    validSourceRefId = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_kernel.position (org_id, id, title, module, role_key, holder_user_id)
       VALUES ($1, $2, $3, 'kernel', 'owner', $4)`,
      [orgA, seatOwnerA, `Giám đốc${ZWSP}${BEL} điều hành`, users.owner],
    );
    await sqlAdmin(
      `INSERT INTO ludy_projects.project (org_id, id, name, owner_user_id, visibility, created_by)
       VALUES ($1, $2, 'Org Visible Project', $3, 'org', $3),
              ($1, $4, 'Private Executive Project', $3, 'private', $3)`,
      [orgA, orgProjectA, users.owner, privateProjectA],
    );

    // Compute deterministic timestamps in Vietnam day bounds so due-date assertions never flake at any time of day.
    const now = new Date();
    const todayBounds = vietnamDayBounds(vietnamToday(now));
    // Two hours before Vietnam midnight: always strictly overdue and never inside today's Vietnam day.
    const overdueAt = new Date(todayBounds.start.getTime() - 2 * 3600_000);
    // Inside today's Vietnam day and after now (so due today, not overdue).
    const todayMid = new Date(Math.min(todayBounds.end.getTime() - 1_000, Math.max(now.getTime() + 60_000, todayBounds.start.getTime() + 60_000)));
    const upcomingAt = new Date(todayBounds.start.getTime() + 2 * 86_400_000);
    // Day 8 (outside the 7-day Vietnam calendar window starting from today).
    const beyondUpcomingAt = new Date(todayBounds.start.getTime() + 7 * 86_400_000 + 3600_000);

    standaloneOverdueTaskA = randomUUID();
    orgProjectTodayTaskA = randomUUID();
    upcomingTaskA = randomUUID();
    beyondUpcomingTaskA = randomUUID();
    privateProjectTaskA = randomUUID();
    delegatedFromPrivateTaskA = randomUUID();
    doneTaskA = randomUUID();
    orgBTask = randomUUID();

    await sqlAdmin(
      `INSERT INTO ludy_kernel.task (
         org_id, id, title, description, kind, assignee_position_id, parent_task_id, source, source_ref,
         created_by_type, created_by_id, status, due, checklist, pending_draft
       ) VALUES
         ($1, $2, $3, $4, 'general', $5, NULL, 'human', $6::jsonb, 'user', $7, 'todo', $8, $9::jsonb, $10::jsonb),
         ($1, $11, 'Org project milestone task', $4, 'delegation', NULL, NULL, 'human', $12::jsonb, 'user', $7, 'in_progress', $13, '[]'::jsonb, NULL),
         ($1, $14, 'Upcoming org task', NULL, 'general', NULL, NULL, 'human', NULL, 'user', $7, 'todo', $15, '[]'::jsonb, NULL),
         ($1, $16, 'Day-8 boundary org task', NULL, 'general', NULL, NULL, 'human', NULL, 'user', $7, 'todo', $17, '[]'::jsonb, NULL),
         ($1, $18, $19, $4, 'general', $5, NULL, 'human', NULL, 'user', $7, 'todo', $8, $9::jsonb, $10::jsonb),
         ($1, $20, 'Delegated follow-up with private parent', NULL, 'delegation', NULL, $18, 'human', NULL, 'user', $7, 'waiting', NULL, '[]'::jsonb, NULL),
         ($1, $21, 'Already completed task', $4, 'general', NULL, NULL, 'human', NULL, 'user', $7, 'done', $8, '[]'::jsonb, NULL),
         ($22, $23, $24, 'org b secret', 'general', NULL, NULL, 'human', NULL, 'user', $25, 'todo', $8, '[]'::jsonb, NULL)`,
      [
        orgA,
        standaloneOverdueTaskA,
        `Gửi báo cáo${ZWSP}${BEL} quý`,
        CANARIES.taskDescription,
        seatOwnerA,
        JSON.stringify({ note: CANARIES.taskFreeSourceRef }),
        users.owner,
        overdueAt.toISOString(),
        JSON.stringify([{ text: CANARIES.taskChecklist, done: false }]),
        JSON.stringify({ text: CANARIES.taskPendingDraft }),
        orgProjectTodayTaskA,
        JSON.stringify({ type: 'project.milestone', id: validSourceRefId }),
        todayMid.toISOString(),
        upcomingTaskA,
        upcomingAt.toISOString(),
        beyondUpcomingTaskA,
        beyondUpcomingAt.toISOString(),
        privateProjectTaskA,
        CANARIES.privateTaskTitle,
        delegatedFromPrivateTaskA,
        doneTaskA,
        orgB,
        orgBTask,
        CANARIES.orgBTask,
        users.foreign,
      ],
    );

    await sqlAdmin(
      `INSERT INTO ludy_projects.project_task (org_id, id, project_id, task_id, added_by)
       VALUES ($1, $2, $3, $4, $5),
              ($1, $6, $7, $8, $5)`,
      [orgA, randomUUID(), orgProjectA, orgProjectTodayTaskA, users.owner, randomUUID(), privateProjectA, privateProjectTaskA],
    );

    // Seed proposals in Org A (finance pending, MCP pending, system pending, approved/executed, disabled-app) and Org B.
    const standingMcpGrant = await makeGrantActor(orgA, users.owner, 'company', ['ludy.read']);
    const standingGrantId = standingMcpGrant.mcp?.grantId as string;
    await sqlAdmin(`UPDATE ludy_kernel.agent_grant SET coworker = 'sales' WHERE org_id = $1 AND id = $2`, [orgA, standingGrantId]);

    pendingFinanceProposalA = randomUUID();
    pendingMcpProposalA = randomUUID();
    pendingSystemProposalA = randomUUID();
    pendingDisbursementBatchProposalA = randomUUID();
    approvedProposalA = randomUUID();
    disabledAppProposalA = randomUUID();
    orgBProposal = randomUUID();

    await sqlAdmin(
      `INSERT INTO ludy_kernel.proposal (
         org_id, id, kind, command, title, payload, eligible_approvers, authors, status,
         decided_by, decided_at, decision_note, result, request_input,
         requested_by_grant, mcp_client_name, mcp_client_host, mcp_coworker, tainted, created_at
       ) VALUES
         ($1, $2, 'finance.voucher', 'finance.voucher.post', $3, $4::jsonb, ARRAY[$5, $6]::uuid[], $7::jsonb, 'pending',
          NULL, NULL, $8, $9::jsonb, $10::jsonb, NULL, NULL, NULL, NULL, true, now() - interval '1 hour'),
         ($1, $11, 'engage.twin', 'kernel.conversation.reply', 'Ignored raw title', $12::jsonb, ARRAY[$5]::uuid[], '[]'::jsonb, 'pending',
          NULL, NULL, NULL, NULL, NULL, $13, 'Vy Test Client', 'vy.example.com', 'sales', true, now() - interval '2 hours'),
         ($1, $14, 'crm.retainer', 'crm.retainer.renewal_approve', 'Gia hạn gói dịch vụ định kỳ', '{}'::jsonb, ARRAY[$5]::uuid[], $15::jsonb, 'pending',
          NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, true, now() - interval '2 hours 30 minutes'),
         ($1, $16, 'finance.disbursement_batch', 'finance.disbursement.approve_batch', 'Đợt chi NCC tháng 12', $17::jsonb, ARRAY[$5]::uuid[], '[]'::jsonb, 'pending',
          NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, true, now() - interval '2 hours 45 minutes'),
         ($1, $18, 'finance.supplier_payment', 'finance.payment.post', 'Thanh toán NCC', $19::jsonb, ARRAY[$5]::uuid[], '[]'::jsonb, 'executed',
          $5, now() - interval '30 minutes', $8, $9::jsonb, NULL, NULL, NULL, NULL, NULL, true, now() - interval '3 hours'),
         ($1, $20, 'ads.budget', 'ads.campaign.pause', $21, $22::jsonb, ARRAY[$5]::uuid[], '[]'::jsonb, 'pending',
          NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, true, now() - interval '10 minutes'),
         ($23, $24, 'finance.voucher', 'finance.voucher.post', $25, $4::jsonb, ARRAY[$26]::uuid[], '[]'::jsonb, 'pending',
          NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, true, now() - interval '5 minutes')`,
      [
        orgA,
        pendingFinanceProposalA,
        `Phiếu chi${ZWSP}${BEL} nhà cung cấp`,
        JSON.stringify({
          total: '1250000.50',
          currency: 'vnd',
          secret: CANARIES.proposalPayload,
          bankAccount: CANARIES.proposalBank,
        }),
        users.owner,
        users.admin,
        JSON.stringify([{ type: 'user', id: users.admin }]),
        CANARIES.proposalNote,
        JSON.stringify({ internal: CANARIES.proposalResult }),
        JSON.stringify({ raw: CANARIES.proposalRequestInput }),
        pendingMcpProposalA,
        JSON.stringify({ secret: CANARIES.proposalPayload }),
        standingGrantId,
        pendingSystemProposalA,
        JSON.stringify([{ type: 'system', component: 'scheduler' }]),
        pendingDisbursementBatchProposalA,
        JSON.stringify({ totalAmount: '8750000', secret: CANARIES.proposalPayload }),
        approvedProposalA,
        JSON.stringify({ amount: '3500000', currency: 'VND', secret: CANARIES.proposalPayload }),
        disabledAppProposalA,
        CANARIES.disabledAppProposal,
        JSON.stringify({ maxSpend: '500000', currency: 'VND' }),
        orgB,
        orgBProposal,
        CANARIES.orgBProposal,
        users.foreign,
      ],
    );

    // Seed waiting (status = 'new') and resolved Inbox conversations in Org A, plus a waiting conversation in Org B.
    const partyA = randomUUID();
    const partyB = randomUUID();
    const connA = randomUUID();
    const connB = randomUUID();
    waitingConvA = randomUUID();
    resolvedConvA = randomUUID();
    orgBConv = randomUUID();

    await sqlAdmin(
      `INSERT INTO ludy_kernel.party (org_id, id, kind, name, email, source_trust)
       VALUES ($1, $2, 'person', $3, 'khach13268@example.test', 'user'),
              ($4, $5, 'person', 'Org B Customer', 'orgb13268@example.test', 'user')`,
      [orgA, partyA, `Khách${ZWSP}${BEL} Hàng A`, orgB, partyB],
    );
    await sqlAdmin(
      `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by)
       VALUES ($1, $2, 'facebook_page', $3, $4, $5),
              ($6, $7, 'facebook_page', $8, 'Org B Page', $9)`,
      [orgA, connA, `ext-a-${connA}`, `Page${ZWSP}${BEL} Chính`, users.owner, orgB, connB, `ext-b-${connB}`, users.foreign],
    );
    await sqlAdmin(
      `INSERT INTO ludy_kernel.conversation (org_id, id, channel_connection_id, kind, external_thread_id, party_id, sender_unverified, status, resolved_at, subject, last_seq, last_message_at, last_inbound_at)
       VALUES ($1, $2, $3, 'direct', $4, $5, false, 'new', NULL, $6, 1, now(), now()),
              ($1, $7, $3, 'direct', $8, $5, false, 'resolved', now(), 'Resolved thread', 1, now(), now()),
              ($9, $10, $11, 'direct', $12, $13, false, 'new', NULL, $14, 1, now(), now())`,
      [
        orgA,
        waitingConvA,
        connA,
        `th-open-${waitingConvA}`,
        partyA,
        `Hỏi giá${ZWSP}${BEL} gói dịch vụ`,
        resolvedConvA,
        `th-resolved-${resolvedConvA}`,
        orgB,
        orgBConv,
        connB,
        `th-b-${orgBConv}`,
        partyB,
        CANARIES.orgBConvSubject,
      ],
    );
    await sqlAdmin(
      `INSERT INTO ludy_kernel.conversation_message (org_id, id, conversation_id, channel_connection_id, kind, seq, direction, author_kind, body, sent_at, tainted)
       VALUES ($1, $2, $3, $4, 'direct', 1, 'in', 'contact', $5, now(), true)`,
      [orgA, randomUUID(), waitingConvA, connA, CANARIES.convBody],
    );
    await sqlAdmin(
      `INSERT INTO ludy_kernel.conversation_note (org_id, id, conversation_id, author_user_id, body)
       VALUES ($1, $2, $3, $4, $5)`,
      [orgA, randomUUID(), waitingConvA, users.owner, CANARIES.convNote],
    );
    await sqlAdmin(
      `INSERT INTO ludy_kernel.conversation_draft (org_id, id, conversation_id, channel_connection_id, kind, basis_seq, source, state, body, written_at)
       VALUES ($1, $2, $3, $4, 'direct', 1, 'asked', 'live', $5, now())`,
      [orgA, randomUUID(), waitingConvA, connA, CANARIES.convDraft],
    );
  }, 300_000);

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  }, 60_000);

  it('enforces company-only owner/admin grants with ludy.read on all 3 queries and refuses member grants, non-grantors, browser sessions, missing scopes, and cross-org callers', async () => {
    const ownerCompany = await asMcp('owner', 'company', ['ludy.read']);
    const adminCompany = await asMcp('admin', 'company', ['ludy.read']);

    for (const ctx of [ownerCompany, adminCompany]) {
      expect((await runtime.query<McpToday>('kernel.mcp.today', {}, ctx)).tainted).toBe(true);
      expect((await runtime.query<McpProposals>('kernel.mcp.proposals', {}, ctx)).tainted).toBe(true);
      expect((await runtime.query<McpTasks>('kernel.mcp.tasks', {}, ctx)).tainted).toBe(true);
    }

    const memberOwnerGrant = await asMcp('owner', 'member', ['ludy.read', 'ludy.member.read']);
    const memberAdminGrant = await asMcp('admin', 'member', ['ludy.read', 'ludy.member.read']);
    const nonGrantorMember = await asMcp('member', 'company', ['ludy.read']);
    const nonGrantorViewer = await asMcp('viewer', 'company', ['ludy.read']);
    const noReadScopeGrant = await asMcp('owner', 'company', ['ludy.social.draft'], orgA, ['ludy.read']);
    const browserOwner = browser('owner');
    const crossOrgCtx = { actor: ownerCompany.actor, orgId: orgB };

    for (const queryName of ['kernel.mcp.today', 'kernel.mcp.proposals', 'kernel.mcp.tasks'] as const) {
      for (const [label, ctx] of [
        ['member-bound owner grant', memberOwnerGrant],
        ['member-bound admin grant', memberAdminGrant],
        ['member role company grant', nonGrantorMember],
        ['viewer role company grant', nonGrantorViewer],
        ['company grant without ludy.read', noReadScopeGrant],
        ['browser session', browserOwner],
        ['cross-org company grant', crossOrgCtx],
      ] as const) {
        const err = await refusal(runtime.query(queryName, {}, ctx));
        expect([401, 403], `${queryName} refused ${label}`).toContain(err.status);
      }
    }
  });

  it('lists org proposals in kernel.mcp.proposals with allowlisted keys, decimal-string money, disabled-app exclusion, filters, and zero leakage of raw payloads or user IDs', async () => {
    const ctx = await asMcp('owner', 'company', ['ludy.read']);
    const pending = await runtime.query<McpProposals>('kernel.mcp.proposals', {}, ctx);

    expect(Object.keys(pending).sort()).toEqual(PROPOSAL_RESPONSE_KEYS);
    expect(pending.tainted).toBe(true);
    expect(pending.total).toBe(4);
    expect(pending.truncated).toBe(false);
    expect(pending.proposals.map((p) => p.id)).toEqual([
      pendingFinanceProposalA,
      pendingMcpProposalA,
      pendingSystemProposalA,
      pendingDisbursementBatchProposalA,
    ]);

    for (const row of pending.proposals) {
      expect(Object.keys(row).sort()).toEqual(PROPOSAL_ROW_KEYS);
    }

    const fin = pending.proposals.find((p) => p.id === pendingFinanceProposalA);
    expect(fin).toMatchObject({
      id: pendingFinanceProposalA,
      kind: 'finance.voucher',
      command: 'finance.voucher.post',
      title: 'Phiếu chi nhà cung cấp',
      state: 'pending',
      amount: '1250000.50',
      currency: 'VND',
      requestedByKind: 'human',
      coworker: null,
      decidedOn: null,
      path: `/inbox/${pendingFinanceProposalA}`,
    });
    expect(typeof fin?.amount).toBe('string');

    const mcpProp = pending.proposals.find((p) => p.id === pendingMcpProposalA);
    expect(mcpProp).toMatchObject({
      id: pendingMcpProposalA,
      kind: 'engage.twin',
      state: 'pending',
      amount: null,
      currency: null,
      requestedByKind: 'mcp',
      coworker: 'sales',
    });

    const sysProp = pending.proposals.find((p) => p.id === pendingSystemProposalA);
    expect(sysProp).toMatchObject({
      id: pendingSystemProposalA,
      kind: 'crm.retainer',
      state: 'pending',
      requestedByKind: 'system',
      coworker: null,
    });

    const batchProp = pending.proposals.find((p) => p.id === pendingDisbursementBatchProposalA);
    expect(batchProp).toMatchObject({
      id: pendingDisbursementBatchProposalA,
      kind: 'finance.disbursement_batch',
      state: 'pending',
      amount: '8750000',
      currency: 'VND',
    });

    const approved = await runtime.query<McpProposals>('kernel.mcp.proposals', { status: 'approved' }, ctx);
    expect(approved.total).toBe(1);
    expect(approved.proposals[0]).toMatchObject({
      id: approvedProposalA,
      state: 'approved',
      amount: '3500000',
      currency: 'VND',
    });
    expect(approved.proposals[0]?.decidedOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);

    const filteredByKind = await runtime.query<McpProposals>('kernel.mcp.proposals', { status: 'pending', kind: 'finance.voucher' }, ctx);
    expect(filteredByKind.total).toBe(1);
    expect(filteredByKind.proposals.map((p) => p.id)).toEqual([pendingFinanceProposalA]);

    const limited = await runtime.query<McpProposals>('kernel.mcp.proposals', { status: 'pending', limit: 1 }, ctx);
    expect(limited.total).toBe(4);
    expect(limited.truncated).toBe(true);
    expect(limited.proposals).toHaveLength(1);

    const serialized = JSON.stringify({ pending, approved });
    expect(serialized).not.toMatch(HIDDEN);
    for (const forbidden of [
      CANARIES.proposalPayload,
      CANARIES.proposalBank,
      CANARIES.proposalNote,
      CANARIES.proposalResult,
      CANARIES.proposalRequestInput,
      CANARIES.disabledAppProposal,
      CANARIES.orgBProposal,
      disabledAppProposalA,
      orgBProposal,
      users.owner,
      users.admin,
      users.foreign,
      'eligible_approvers',
      'decision_note',
      'decided_by',
      'request_input',
    ]) {
      expect(serialized, `must not leak ${forbidden}`).not.toContain(forbidden);
    }
  });

  it('lists open org and standalone tasks in kernel.mcp.tasks, excludes private-project tasks and sealed briefings, strips private fields, and honors status/due filters', async () => {
    const ctx = await asMcp('owner', 'company', ['ludy.read']);
    const open = await runtime.query<McpTasks>('kernel.mcp.tasks', {}, ctx);

    expect(Object.keys(open).sort()).toEqual(TASK_RESPONSE_KEYS);
    expect(open.tainted).toBe(true);
    expect(open.total).toBe(5);
    expect(open.truncated).toBe(false);
    expect(open.tasks.map((t) => t.id)).toEqual([
      standaloneOverdueTaskA,
      orgProjectTodayTaskA,
      upcomingTaskA,
      beyondUpcomingTaskA,
      delegatedFromPrivateTaskA,
    ]);

    for (const row of open.tasks) {
      expect(Object.keys(row).sort()).toEqual(TASK_ROW_KEYS);
    }

    // Delegated child task whose parent belongs to a private project must mask parentTaskId to null via RLS join.
    const delegatedChild = open.tasks.find((t) => t.id === delegatedFromPrivateTaskA);
    expect(delegatedChild?.parentTaskId).toBeNull();

    const standalone = open.tasks.find((t) => t.id === standaloneOverdueTaskA);
    expect(standalone).toMatchObject({
      id: standaloneOverdueTaskA,
      title: 'Gửi báo cáo quý',
      state: 'todo',
      overdue: true,
      assigneePositionId: seatOwnerA,
      assigneeTitle: 'Giám đốc điều hành',
      sourceLink: null,
      path: `/tasks/${standaloneOverdueTaskA}`,
    });

    const orgProjTask = open.tasks.find((t) => t.id === orgProjectTodayTaskA);
    expect(orgProjTask).toMatchObject({
      id: orgProjectTodayTaskA,
      state: 'in_progress',
      kind: 'delegation',
      sourceLink: { type: 'project.milestone', id: validSourceRefId },
    });

    const overdueOnly = await runtime.query<McpTasks>('kernel.mcp.tasks', { due: 'overdue' }, ctx);
    expect(overdueOnly.total).toBe(1);
    expect(overdueOnly.tasks.map((t) => t.id)).toEqual([standaloneOverdueTaskA]);

    const todayOnly = await runtime.query<McpTasks>('kernel.mcp.tasks', { due: 'today' }, ctx);
    expect(todayOnly.tasks.map((t) => t.id)).toContain(orgProjectTodayTaskA);
    expect(todayOnly.tasks.map((t) => t.id)).not.toContain(privateProjectTaskA);

    const upcomingOnly = await runtime.query<McpTasks>('kernel.mcp.tasks', { due: 'upcoming' }, ctx);
    expect(upcomingOnly.tasks.map((t) => t.id)).toContain(upcomingTaskA);
    expect(upcomingOnly.tasks.map((t) => t.id)).not.toContain(standaloneOverdueTaskA);
    // Day 8 task sits outside the 7-day Vietnam calendar window starting from today.
    expect(upcomingOnly.tasks.map((t) => t.id)).not.toContain(beyondUpcomingTaskA);

    const doneOnly = await runtime.query<McpTasks>('kernel.mcp.tasks', { status: 'done' }, ctx);
    expect(doneOnly.total).toBe(1);
    expect(doneOnly.tasks.map((t) => t.id)).toEqual([doneTaskA]);

    const limited = await runtime.query<McpTasks>('kernel.mcp.tasks', { limit: 2 }, ctx);
    expect(limited.total).toBe(5);
    expect(limited.truncated).toBe(true);
    expect(limited.tasks).toHaveLength(2);

    // Sealed `member_briefing` context must read zero rows from `ludy_kernel.task` via `briefing_sealed_closed` RLS.
    const briefingRows = await asSealed(
      {
        v: 1,
        org: orgA,
        actor: 'agent',
        user: null,
        role: 'member',
        agent: randomUUID(),
        run: null,
        position: null,
        module: 'kernel',
        max_risk: 'R0',
        tainted: true,
        le_scope: ['*'],
        flags: [],
        kind: 'member_briefing',
        member: users.owner,
      },
      async (c) => (await c.query<{ id: string }>('SELECT id FROM ludy_kernel.task')).rows,
    );
    expect(briefingRows).toEqual([]);

    const serialized = JSON.stringify({ open, overdueOnly, todayOnly, upcomingOnly, doneOnly });
    expect(serialized).not.toMatch(HIDDEN);
    for (const forbidden of [
      CANARIES.privateTaskTitle,
      CANARIES.taskDescription,
      CANARIES.taskChecklist,
      CANARIES.taskPendingDraft,
      CANARIES.taskFreeSourceRef,
      CANARIES.orgBTask,
      privateProjectTaskA,
      orgBTask,
      users.owner,
      users.foreign,
      'description',
      'checklist',
      'pending_draft',
      'holder_user_id',
      'created_by_id',
    ]) {
      expect(serialized, `must not leak ${forbidden}`).not.toContain(forbidden);
    }
  });

  it('returns a self-contained company Today summary in kernel.mcp.today with accurate counts, highlights, signals, and zero leakage across orgs or private tables', async () => {
    const ctx = await asMcp('owner', 'company', ['ludy.read']);
    const today = await runtime.query<McpToday>('kernel.mcp.today', {}, ctx);

    expect(Object.keys(today).sort()).toEqual(TODAY_RESPONSE_KEYS);
    expect(Object.keys(today.counts).sort()).toEqual(TODAY_COUNTS_KEYS);
    expect(today.tainted).toBe(true);
    expect(today.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(today.counts.pendingProposals).toBe(4);
    expect(today.counts.openTasks).toBe(5);
    expect(today.counts.overdueTasks).toBe(1);
    expect(today.counts.dueTodayTasks).toBeGreaterThanOrEqual(1);
    expect(today.counts.waitingConversations).toBe(1);
    expect(today.counts.signals).toBe(today.signals.items.length);

    expect(today.proposals.map((p) => p.id)).toEqual([
      pendingFinanceProposalA,
      pendingMcpProposalA,
      pendingSystemProposalA,
      pendingDisbursementBatchProposalA,
    ]);
    expect(today.tasks.map((t) => t.id)).toEqual([
      standaloneOverdueTaskA,
      orgProjectTodayTaskA,
      upcomingTaskA,
      beyondUpcomingTaskA,
      delegatedFromPrivateTaskA,
    ]);
    expect(today.conversations).toHaveLength(1);
    expect(Object.keys(today.conversations[0] ?? {}).sort()).toEqual(TODAY_CONV_KEYS);
    expect(today.conversations[0]).toMatchObject({
      id: waitingConvA,
      kind: 'direct',
      provider: 'facebook_page',
      channelName: 'Page Chính',
      contactName: 'Khách Hàng A',
      subject: 'Hỏi giá gói dịch vụ',
      path: `/social/inbox?c=${waitingConvA}`,
    });

    // Respects limit across all highlight slices while keeping exact org-scoped counts.
    const compact = await runtime.query<McpToday>('kernel.mcp.today', { limit: 1 }, ctx);
    expect(compact.counts.pendingProposals).toBe(4);
    expect(compact.counts.openTasks).toBe(5);
    expect(compact.proposals).toHaveLength(1);
    expect(compact.tasks).toHaveLength(1);
    expect(compact.conversations).toHaveLength(1);

    const serialized = JSON.stringify(today);
    expect(serialized).not.toMatch(HIDDEN);
    for (const forbidden of [
      CANARIES.proposalPayload,
      CANARIES.proposalBank,
      CANARIES.proposalNote,
      CANARIES.proposalResult,
      CANARIES.proposalRequestInput,
      CANARIES.disabledAppProposal,
      CANARIES.privateTaskTitle,
      CANARIES.taskDescription,
      CANARIES.taskChecklist,
      CANARIES.taskPendingDraft,
      CANARIES.taskFreeSourceRef,
      CANARIES.convBody,
      CANARIES.convNote,
      CANARIES.convDraft,
      CANARIES.orgBProposal,
      CANARIES.orgBTask,
      CANARIES.orgBConvSubject,
      privateProjectTaskA,
      disabledAppProposalA,
      resolvedConvA,
      orgBProposal,
      orgBTask,
      orgBConv,
      users.owner,
      users.admin,
      users.foreign,
    ]) {
      expect(serialized, `ludy_today must not leak ${forbidden}`).not.toContain(forbidden);
    }
  });

  it('rejects strict-schema violations and stays strictly read-only without approving proposals or mutating tasks', async () => {
    const ctx = await asMcp('owner', 'company', ['ludy.read']);

    for (const bad of [{ extra: true }, { orgId: orgB }, { limit: 0 }, { limit: 16 }, { limit: '5' }]) {
      expect((await refusal(runtime.query('kernel.mcp.today', bad, ctx))).status, `today ${JSON.stringify(bad)}`).toBeLessThan(500);
    }
    for (const bad of [{ extra: true }, { orgId: orgB }, { status: 'executed' }, { limit: 0 }, { limit: 51 }]) {
      expect((await refusal(runtime.query('kernel.mcp.proposals', bad, ctx))).status, `proposals ${JSON.stringify(bad)}`).toBeLessThan(500);
    }
    for (const bad of [{ extra: true }, { orgId: orgB }, { status: 'invalid' }, { due: 'yesterday' }, { limit: 0 }, { limit: 51 }]) {
      expect((await refusal(runtime.query('kernel.mcp.tasks', bad, ctx))).status, `tasks ${JSON.stringify(bad)}`).toBeLessThan(500);
    }

    // Running all 3 reads leaves database state untouched, and proposal approval via a read grant is refused.
    await runtime.query('kernel.mcp.today', {}, ctx);
    await runtime.query('kernel.mcp.proposals', {}, ctx);
    await runtime.query('kernel.mcp.tasks', {}, ctx);

    const propState = await sqlAdmin<{ status: string }>('SELECT status FROM ludy_kernel.proposal WHERE org_id = $1 AND id = $2', [orgA, pendingFinanceProposalA]);
    const taskState = await sqlAdmin<{ status: string }>('SELECT status FROM ludy_kernel.task WHERE org_id = $1 AND id = $2', [orgA, standaloneOverdueTaskA]);
    expect(propState.rows[0]?.status).toBe('pending');
    expect(taskState.rows[0]?.status).toBe('todo');

    const approveErr = await refusal(runtime.execute('kernel.proposal.approve', { id: pendingFinanceProposalA, revision: 1 }, ctx));
    expect(approveErr.status).toBe(403);
    expect(approveErr.code).toBe('FORBIDDEN');
    expect(approveErr.details).toMatchObject({ rule: 'mcp_scope' });
  });
});
