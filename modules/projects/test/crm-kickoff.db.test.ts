// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for Wave 32A Slice 1 (#10249):
// CRM Quote / Deal -> Project Kickoff Engine (per docs/plan/cross-app-deep-linking.md section 6 Wave 2A).
//   1) Accepted quote -> atomic project creation with client_party_id, VND budget, milestones from selected lines,
//      builtin/custom template, SOP Playbook run, and optional Client Portal link (with token_hash only)
//   2) Subtotal fallback to total, explicit selectedLineNos, tainted metadata propagation, salesOrderId verification
//   3) Quote status gate (draft/declined/superseded 409; sent requires completed eSign envelope or allowSentQuote)
//   4) Private visibility: refuses enableClientPortal (422), enforces project_crm_quote_uq (409) with zero orphan
//      tasks and zero private-project ID leakage to non-members
//   5) CRM module uninstalled / org app OFF fail-closed (MODULE_OFF 404)
//   6) projects.project.by_crm_source caller-RLS reverse lookup (private visibility, cross-org isolation, bounds)
//   7) Viewer & agent authorization refusal, DB CHECK project_template_no_crm_source_ck, and zero cross-schema boundary check.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelManifest, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  zId,
  zProjectByCrmSourceResult,
  zProjectCreateFromCrmQuoteResult,
  type ProjectByCrmSourceResult,
  type ProjectCreateFromCrmQuoteResult,
  type ProjectDetail,
  type ProjectListResult,
  type ProjectMilestonesListResult,
  type ProjectPortalLinkListResult,
  type Quote,
  type SalesOrder,
  type SalesOrderSummary,
  type SignEnvelopeBySourceItem,
  type SopPlaybookMutateResult,
} from '@ludy/kernel-contract';
import { DomainError, Runtime, defineQuery, type AgentActor, type QueryDef } from '@ludy/kernel-runtime';
import { projectsCommands, projectsManifest, projectsQueries } from '../src/index.ts';

type Pool = ReturnType<typeof createPool>;
interface QueryClient {
  query: Pool['query'];
}

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const CRM_KICKOFF_SOURCE = fileURLToPath(new URL('../src/crm-kickoff.ts', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

describe('Wave 32A Slice 1 boundary guard (#10249)', () => {
  it('contains zero cross-schema SQL and zero imports from CRM or eSign modules', () => {
    const rawSource = readFileSync(CRM_KICKOFF_SOURCE, 'utf8');
    const codeOnly = rawSource
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
    expect(codeOnly).not.toMatch(/\bludy_crm\b/);
    expect(codeOnly).not.toMatch(/\bludy_sign\b/);
    expect(codeOnly).not.toMatch(/modules\/crm|modules\/sign/);
    expect(codeOnly).not.toMatch(/@ludy\/mod-crm|@ludy\/mod-sign/);
  });
});

suite('Wave 32A Slice 1: CRM Quote/Deal -> Project Kickoff Engine (#10249)', () => {
  const dbName = `ludy_test_w32a_s1_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminPool: Pool | undefined;
  let appPool: Pool | undefined;
  let db: Db;
  let rtFull: Runtime;
  let rtNoCrm: Runtime;

  // In-memory caller-scoped CRM and eSign query stores (strictly keyed by orgId, simulating module RLS).
  const quoteStore = new Map<string, { orgId: string; quote: Quote }>();
  const salesOrderStore = new Map<string, { orgId: string; order: SalesOrder }>();
  const signEnvelopeStore = new Map<string, { orgId: string; items: SignEnvelopeBySourceItem[] }>();

  const stubCrmQueries: QueryDef<unknown, unknown>[] = [
    defineQuery({
      name: 'crm.quote.get',
      input: z.strictObject({ quoteId: zId }),
      access: ['owner', 'admin', 'member', 'viewer'],
      handler: async (ctx, input): Promise<Quote> => {
        const rec = quoteStore.get(input.quoteId);
        if (!rec || rec.orgId !== ctx.orgId) {
          throw new DomainError('QUOTE_NOT_FOUND', 404, 'Không tìm thấy báo giá');
        }
        return rec.quote;
      },
    }),
    defineQuery({
      name: 'crm.sales_order.get',
      input: z.strictObject({ orderId: zId }),
      access: ['owner', 'admin', 'member', 'viewer'],
      handler: async (ctx, input): Promise<SalesOrder> => {
        const rec = salesOrderStore.get(input.orderId);
        if (!rec || rec.orgId !== ctx.orgId) {
          throw new DomainError('SALES_ORDER_NOT_FOUND', 404, 'Không tìm thấy đơn hàng');
        }
        return rec.order;
      },
    }),
    defineQuery({
      name: 'crm.deal.sales_orders',
      input: z.strictObject({ dealId: zId }),
      access: ['owner', 'admin', 'member', 'viewer'],
      handler: async (ctx, input): Promise<SalesOrderSummary[]> => {
        const matches: SalesOrderSummary[] = [];
        for (const rec of salesOrderStore.values()) {
          if (rec.orgId === ctx.orgId && rec.order.dealId === input.dealId) {
            matches.push({
              id: rec.order.id,
              number: rec.order.number,
              quoteId: rec.order.quoteId,
              quoteNumber: rec.order.quoteNumber,
              dealId: rec.order.dealId,
              dealTitle: rec.order.dealTitle,
              partyId: rec.order.partyId,
              buyerName: rec.order.buyerName,
              orderDate: rec.order.orderDate,
              status: rec.order.status,
              subtotal: rec.order.subtotal,
              vatAmount: rec.order.vatAmount,
              total: rec.order.total,
              lineCount: rec.order.lineCount,
              version: rec.order.version,
              confirmedAt: rec.order.confirmedAt,
              cancelledAt: rec.order.cancelledAt,
              acceptedVia: rec.order.acceptedVia,
              acceptedEnvelopeId: rec.order.acceptedEnvelopeId,
            });
          }
        }
        return matches;
      },
    }),
  ] as unknown as QueryDef<unknown, unknown>[];

  const stubSignQueries: QueryDef<unknown, unknown>[] = [
    defineQuery({
      name: 'sign.envelope.by_source',
      input: z.strictObject({
        sourceKind: z.string(),
        sourceIds: z.array(zId),
      }),
      access: ['owner', 'admin', 'member', 'viewer'],
      handler: async (ctx, input): Promise<{ items: SignEnvelopeBySourceItem[] }> => {
        const items: SignEnvelopeBySourceItem[] = [];
        for (const sourceId of input.sourceIds) {
          const rec = signEnvelopeStore.get(`${input.sourceKind}:${sourceId}`);
          if (rec && rec.orgId === ctx.orgId) {
            items.push(...rec.items);
          }
        }
        return { items };
      },
    }),
  ] as unknown as QueryDef<unknown, unknown>[];

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal1' as const,
    sessionId: randomUUID(),
  });
  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function withAdmin<T>(fn: (c: QueryClient) => Promise<T>): Promise<T> {
    const client = await adminPool!.connect();
    try {
      return await fn(client);
    } finally {
      client.release();
    }
  }

  async function newPerson(tag: string) {
    const email = `${tag}-${randomUUID().slice(0, 8)}@w32a-s1.test`;
    const userId = await upsertIdentity(db, {
      issuer: 'crove-auth',
      subject: randomUUID(),
      email,
      name: `User ${tag}`,
    });
    return { email, userId };
  }

  async function inviteAndAccept(
    ownerId: string,
    orgId: string,
    email: string,
    userId: string,
    role: 'admin' | 'member' | 'viewer',
  ) {
    const inv = await rtFull.execute<{ acceptPath: string }>(
      'kernel.member.invite.create',
      { email, role },
      { actor: asMfa(ownerId), orgId, idempotencyKey: randomUUID() },
    );
    await rtFull.executeOrgless(
      'kernel.member.invite.accept',
      { token: inv.acceptPath.split('#')[1] },
      { actor: asUser(userId) },
    );
  }

  async function seedParty(orgId: string, name: string): Promise<string> {
    const partyId = randomUUID();
    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.party (org_id, id, kind, name)
         VALUES ($1, $2, 'organization', $3)`,
        [orgId, partyId, name],
      );
    });
    return partyId;
  }

  async function seedAgentAndRun(orgId: string, createdBy: string): Promise<AgentActor> {
    const agentId = randomUUID();
    const positionId = randomUUID();
    const runId = randomUUID();
    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.agent (org_id, id, template_key, display_name, kind, max_risk, status, created_by)
         VALUES ($1, $2, 'finance.chief_accountant', $3, 'org_chart', 'R1', 'active', $4)`,
        [orgId, agentId, `Agent-${agentId.slice(0, 8)}`, createdBy],
      );
      await c.query(
        `INSERT INTO ludy_kernel.position (org_id, id, title, module, role_key, holder_agent_id, le_scope, status)
         VALUES ($1, $2, 'Vai tro AI', 'finance', 'finance.chief_accountant', $3, ARRAY['*']::text[], 'active')`,
        [orgId, positionId, agentId],
      );
      await c.query(
        `INSERT INTO ludy_kernel.ai_run (org_id, id, agent_id, module, status, tainted, started_at, expires_at)
         VALUES ($1, $2, $3, 'finance', 'running', false, now(), now() + interval '30 minutes')`,
        [orgId, runId, agentId],
      );
    });
    return { type: 'agent', agentId, runId };
  }

  function makeQuote(params: {
    orgId: string;
    partyId: string;
    dealId?: string;
    quoteId?: string;
    status: Quote['status'];
    expired?: boolean;
    sentAt?: string | null;
    dealTitle?: string;
    number?: string;
    currency?: string;
    subtotal?: string;
    total?: string;
    tainted?: boolean;
    lines?: Quote['lines'];
    acceptedLineNos?: number[] | null;
  }): Quote {
    const id = params.quoteId ?? randomUUID();
    const dealId = params.dealId ?? randomUUID();
    const nowIso = new Date().toISOString();
    const lines = params.lines ?? [
      {
        lineNo: 1,
        kind: 'item',
        description: 'Thiet ke UI/UX va Brand System',
        unit: 'goi',
        quantity: '1',
        unitPrice: '10000000',
        discountPercent: '0',
        vatRate: '10',
        amount: '10000000',
        vatAmount: '1000000',
        stockItemId: null,
        optional: false,
        selected: true,
      },
      {
        lineNo: 2,
        kind: 'text',
        description: 'Ghi chu: Bao gom 2 lan chinh sua giao dien',
        unit: null,
        quantity: null,
        unitPrice: null,
        discountPercent: '0',
        vatRate: null,
        amount: '0',
        vatAmount: '0',
        stockItemId: null,
        optional: false,
        selected: true,
      },
      {
        lineNo: 3,
        kind: 'item',
        description: 'Phat trien Backend va Thanh toan',
        unit: 'goi',
        quantity: '1',
        unitPrice: '15000000',
        discountPercent: '0',
        vatRate: '10',
        amount: '15000000',
        vatAmount: '1500000',
        stockItemId: null,
        optional: false,
        selected: true,
      },
      {
        lineNo: 4,
        kind: 'item',
        description: 'Goi bao tri mo rong (khach khong chon)',
        unit: 'thang',
        quantity: '3',
        unitPrice: '2000000',
        discountPercent: '0',
        vatRate: '10',
        amount: '6000000',
        vatAmount: '600000',
        stockItemId: null,
        optional: true,
        selected: false,
      },
      {
        lineNo: 5,
        kind: 'item',
        description: 'Dao tao su dung mien phi',
        unit: 'buoi',
        quantity: '1',
        unitPrice: '0',
        discountPercent: '0',
        vatRate: '0',
        amount: '0',
        vatAmount: '0',
        stockItemId: null,
        optional: false,
        selected: true,
      },
    ];
    const quote: Quote = {
      id,
      dealId,
      dealTitle: params.dealTitle ?? 'Trien khai Website Thuong mai Dien tu',
      partyId: params.partyId,
      partyName: 'Cong ty TNHH Minh Phat',
      number: params.number ?? `BG-2027-${id.slice(0, 4).toUpperCase()}`,
      revision: 1,
      revisesId: null,
      status: params.status,
      expired: params.expired ?? false,
      validUntil: '2027-07-31',
      currency: params.currency ?? 'VND',
      subtotal: params.subtotal ?? '25000000',
      vatAmount: '2500000',
      total: params.total ?? '27500000',
      lineCount: lines.length,
      sentAt: params.sentAt !== undefined ? params.sentAt : params.status === 'draft' ? null : nowIso,
      sentVia: params.status === 'draft' ? null : 'email',
      firstViewedAt: null,
      version: 1,
      createdBy: randomUUID(),
      createdAt: nowIso,
      updatedAt: nowIso,
      actorOrigin: 'ui',
      tainted: params.tainted ?? false,
      notes: null,
      terms: null,
      buyer: {
        name: 'Cong ty TNHH Minh Phat',
        taxCode: '0312345678',
        address: 'TP. Ho Chi Minh',
        email: 'billing@minhphat.test',
      },
      lines,
      links: [],
      ...(params.acceptedLineNos !== undefined ? { acceptedLineNos: params.acceptedLineNos } : {}),
    };
    quoteStore.set(id, { orgId: params.orgId, quote });
    return quote;
  }

  function makeSalesOrder(params: {
    orgId: string;
    quote: Quote;
    status?: SalesOrder['status'];
  }): SalesOrder {
    const id = randomUUID();
    const nowIso = new Date().toISOString();
    const order: SalesOrder = {
      id,
      number: `DH-2027-${id.slice(0, 4).toUpperCase()}`,
      quoteId: params.quote.id,
      quoteNumber: params.quote.number,
      dealId: params.quote.dealId,
      dealTitle: params.quote.dealTitle,
      partyId: params.quote.partyId,
      buyerName: params.quote.partyName,
      orderDate: '2027-06-05',
      status: params.status ?? 'confirmed',
      subtotal: params.quote.subtotal,
      vatAmount: params.quote.vatAmount,
      total: params.quote.total,
      lineCount: params.quote.lines.length,
      version: 1,
      confirmedAt: nowIso,
      cancelledAt: params.status === 'cancelled' ? nowIso : null,
      acceptedVia: 'email',
      acceptedEnvelopeId: null,
      issuerEntityId: randomUUID(),
      currency: 'VND',
      buyer: {
        kind: 'business',
        name: params.quote.partyName,
        taxCode: '0312345678',
        address: 'TP. Ho Chi Minh',
        email: 'billing@minhphat.test',
      },
      cancelReason: params.status === 'cancelled' ? 'Khach doi ke hoach' : null,
      lines: params.quote.lines,
      deliveries: [],
      deliveryTotals: [],
    };
    salesOrderStore.set(id, { orgId: params.orgId, order });
    return order;
  }

  const exec = <T>(rt: Runtime, userId: string, orgId: string, command: string, input: unknown) =>
    rt.execute<T>(command, input, { actor: asUser(userId), orgId, idempotencyKey: randomUUID() });

  const query = <T>(rt: Runtime, userId: string, orgId: string, name: string, input: unknown = {}) =>
    rt.query<T>(name, input, { actor: asUser(userId), orgId });

  beforeAll(async () => {
    const root = createPool({ connectionString: ADMIN as string, max: 1 });
    try {
      await root.query(`CREATE DATABASE ${dbName}`);
    } finally {
      await root.end();
    }

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    const adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'w32a-s1-app-pw', ludy_worker: 'w32a-s1-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'w32a-s1-app-pw';

    adminPool = createPool({ connectionString: adminUrl, max: 2 });
    appPool = createPool({ connectionString: appUrl.toString(), max: 6 });

    db = createDb(appPool);
    rtFull = new Runtime(db, {
      manifests: [kernelManifest.tables, projectsManifest.tables],
      stepUp: 'required',
    }).register({
      commands: [...kernelCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...projectsQueries, ...stubCrmQueries, ...stubSignQueries],
    });

    rtNoCrm = new Runtime(db, {
      manifests: [kernelManifest.tables, projectsManifest.tables],
      stepUp: 'required',
    }).register({
      commands: [...kernelCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...projectsQueries],
    });
  }, 120_000);

  afterAll(async () => {
    await Promise.allSettled([appPool?.end(), adminPool?.end()]);
    if (!ADMIN) return;
    const root = createPool({ connectionString: ADMIN, max: 1 });
    try {
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    } finally {
      await root.end();
    }
  }, 60_000);

  it('creates an atomic project from an accepted CRM quote with VND budget, milestones, template, SOP playbook, and portal link', async () => {
    const owner = await newPerson('owner');
    const memberA = await newPerson('member-a');
    const memberB = await newPerson('member-b');
    const viewer = await newPerson('viewer');
    const outsider = await newPerson('outsider');

    const { orgId } = await createOrg(rtFull, asUser(owner.userId), 'Studio Minh Phat');
    const { orgId: otherOrgId } = await createOrg(rtFull, asUser(outsider.userId), 'Other Org');

    await inviteAndAccept(owner.userId, orgId, memberA.email, memberA.userId, 'member');
    await inviteAndAccept(owner.userId, orgId, memberB.email, memberB.userId, 'member');
    await inviteAndAccept(owner.userId, orgId, viewer.email, viewer.userId, 'viewer');

    const clientPartyId = await seedParty(orgId, 'Cong ty TNHH Minh Phat');
    const otherPartyId = await seedParty(otherOrgId, 'Khach hang Khac');

    // Create an org-level SOP Playbook to compose during kickoff.
    const createdPlaybook = await exec<SopPlaybookMutateResult>(
      rtFull,
      owner.userId,
      orgId,
      'projects.sop_playbook.create',
      {
        name: 'SOP Kickoff Khach hang Moi',
        cadence: 'manual',
        steps: [
          { title: 'Hop kickoff va xac nhan pham vi', relativeWorkingDays: 1 },
          { title: 'Thiet lap moi truong staging', relativeWorkingDays: 3 },
        ],
      },
    );
    const playbookId = createdPlaybook.playbook.id;

    // 1. Accepted quote with confirmed sales order, builtin template, milestones from lines, playbook, and client portal.
    const acceptedQuote = makeQuote({
      orgId,
      partyId: clientPartyId,
      status: 'accepted',
    });
    const confirmedOrder = makeSalesOrder({ orgId, quote: acceptedQuote, status: 'confirmed' });
    const rawPortalToken = randomBytes(32).toString('base64url');
    const portalTokenHash = createHash('sha256').update(rawPortalToken).digest('hex');

    const kickoff = await exec<ProjectCreateFromCrmQuoteResult>(
      rtFull,
      owner.userId,
      orgId,
      'projects.project.create_from_crm_quote',
      {
        quoteId: acceptedQuote.id,
        billingMode: 'fixed_fee',
        builtinKey: 'client-contract-delivery',
        playbookId,
        createMilestonesFromLines: true,
        enableClientPortal: true,
        portalLabel: 'Cong khach hang Minh Phat',
        portalTokenHash,
        startOn: '2027-06-10',
        targetOn: '2027-07-30',
      },
    );
    expect(zProjectCreateFromCrmQuoteResult.parse(kickoff)).toEqual(kickoff);
    expect(kickoff.crmQuoteId).toBe(acceptedQuote.id);
    expect(kickoff.crmDealId).toBe(acceptedQuote.dealId);
    expect(kickoff.crmSalesOrderId).toBe(confirmedOrder.id);
    expect(kickoff.clientPartyId).toBe(clientPartyId);
    expect(kickoff.budgetAmount).toBe('25000000.00');
    expect(kickoff.budgetCurrency).toBe('VND');
    expect(kickoff.playbookRunId).not.toBeNull();
    expect(kickoff.playbookTasksCreatedCount).toBe(2);
    expect(kickoff.taskIds.length).toBeGreaterThan(2);
    expect(kickoff.portalLinkId).not.toBeNull();
    expect(JSON.stringify(kickoff)).not.toContain(rawPortalToken);

    // Verify project detail & list expose CRM linkage.
    const detail = await query<ProjectDetail>(rtFull, owner.userId, orgId, 'projects.project.get', {
      id: kickoff.projectId,
    });
    expect(detail.crmQuoteId).toBe(acceptedQuote.id);
    expect(detail.crmDealId).toBe(acceptedQuote.dealId);
    expect(detail.crmSalesOrderId).toBe(confirmedOrder.id);
    expect(detail.clientPartyId).toBe(clientPartyId);
    expect(detail.budgetAmount).toBe('25000000.00');
    expect(detail.budgetCurrency).toBe('VND');

    const list = await query<ProjectListResult>(rtFull, owner.userId, orgId, 'projects.project.list', {});
    const listed = list.projects.find((p) => p.id === kickoff.projectId);
    expect(listed?.crmQuoteId).toBe(acceptedQuote.id);
    expect(listed?.crmDealId).toBe(acceptedQuote.dealId);
    expect(listed?.crmSalesOrderId).toBe(confirmedOrder.id);

    // Verify milestones include quote selected item lines (2 positive billable + 1 zero-amount non-billable)
    // and skip text line (line 2) and unselected optional line (line 4).
    const msList = await query<ProjectMilestonesListResult>(
      rtFull,
      owner.userId,
      orgId,
      'projects.milestone.list',
      { projectId: kickoff.projectId },
    );
    const uiMs = msList.milestones.find((m) => m.name === 'Thiet ke UI/UX va Brand System');
    const beMs = msList.milestones.find((m) => m.name === 'Phat trien Backend va Thanh toan');
    const freeMs = msList.milestones.find((m) => m.name === 'Dao tao su dung mien phi');
    expect(uiMs?.billableAmount).toBe('10000000.0000');
    expect(uiMs?.billingCurrency).toBe('VND');
    expect(beMs?.billableAmount).toBe('15000000.0000');
    expect(freeMs).toBeDefined();
    expect(freeMs?.billableAmount).toBeNull();
    expect(msList.milestones.some((m) => m.name.includes('Ghi chu:'))).toBe(false);
    expect(msList.milestones.some((m) => m.name.includes('khach khong chon'))).toBe(false);

    // Verify Client Portal link was created with SHA-256 token_hash only.
    const portalList = await query<ProjectPortalLinkListResult>(
      rtFull,
      owner.userId,
      orgId,
      'projects.portal.link.list',
      { projectId: kickoff.projectId },
    );
    expect(portalList.links.some((l) => l.id === kickoff.portalLinkId)).toBe(true);
    await withAdmin(async (c) => {
      const { rows } = await c.query<{ token_hash: string }>(
        'SELECT token_hash FROM ludy_projects.portal_link WHERE org_id = $1 AND id = $2',
        [orgId, kickoff.portalLinkId],
      );
      expect(rows[0]?.token_hash).toBe(portalTokenHash);

      const auditRows = await c.query<{ detail: Record<string, unknown> }>(
        `SELECT detail FROM ludy_kernel.audit_event
         WHERE org_id = $1 AND command = 'projects.project.create_from_crm_quote'
         ORDER BY occurred_at DESC LIMIT 1`,
        [orgId],
      );
      const detailJson = JSON.stringify(auditRows.rows[0]?.detail ?? {});
      expect(detailJson).toContain(acceptedQuote.id);
      expect(detailJson).not.toContain(rawPortalToken);
      expect(detailJson).not.toContain('Trien khai Website Thuong mai Dien tu');
    });

    // 2. Duplicate kickoff on org-visible project -> 409 PROJECT_CRM_QUOTE_ALREADY_LINKED with existingProjectId, zero orphan tasks.
    const taskCountBeforeDup = await withAdmin(async (c) => {
      const r = await c.query<{ cnt: string }>('SELECT count(*)::text AS cnt FROM ludy_kernel.task WHERE org_id = $1', [
        orgId,
      ]);
      return Number(r.rows[0]?.cnt ?? 0);
    });
    await expect(
      exec(rtFull, memberA.userId, orgId, 'projects.project.create_from_crm_quote', {
        quoteId: acceptedQuote.id,
        builtinKey: 'client-contract-delivery',
      }),
    ).rejects.toMatchObject({
      code: 'PROJECT_CRM_QUOTE_ALREADY_LINKED',
      status: 409,
      details: { existingProjectId: kickoff.projectId },
    });
    const taskCountAfterDup = await withAdmin(async (c) => {
      const r = await c.query<{ cnt: string }>('SELECT count(*)::text AS cnt FROM ludy_kernel.task WHERE org_id = $1', [
        orgId,
      ]);
      return Number(r.rows[0]?.cnt ?? 0);
    });
    expect(taskCountAfterDup).toBe(taskCountBeforeDup);

    // 3. Private visibility: portal creation refused (422), missing portalTokenHash refused (422 VALIDATION),
    //    private project duplicate does NOT leak existingProjectId to non-member!
    const privQuote = makeQuote({
      orgId,
      partyId: clientPartyId,
      status: 'accepted',
      dealTitle: 'Du an Noi bo Mat',
    });
    await expect(
      exec(rtFull, memberA.userId, orgId, 'projects.project.create_from_crm_quote', {
        quoteId: privQuote.id,
        enableClientPortal: true,
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION', status: 422 });
    await expect(
      exec(rtFull, memberA.userId, orgId, 'projects.project.create_from_crm_quote', {
        quoteId: privQuote.id,
        visibility: 'private',
        enableClientPortal: true,
        portalTokenHash,
      }),
    ).rejects.toMatchObject({
      code: 'PROJECT_PORTAL_PRIVATE_FORBIDDEN',
      status: 422,
    });

    const privKickoff = await exec<ProjectCreateFromCrmQuoteResult>(
      rtFull,
      memberA.userId,
      orgId,
      'projects.project.create_from_crm_quote',
      {
        quoteId: privQuote.id,
        visibility: 'private',
      },
    );
    expect(privKickoff.portalLinkId).toBeNull();

    // Member A (member of private project) sees existingProjectId on retry.
    await expect(
      exec(rtFull, memberA.userId, orgId, 'projects.project.create_from_crm_quote', {
        quoteId: privQuote.id,
      }),
    ).rejects.toMatchObject({
      code: 'PROJECT_CRM_QUOTE_ALREADY_LINKED',
      status: 409,
      details: { existingProjectId: privKickoff.projectId },
    });

    // Member B (NOT a member of Member A's private project) gets 409 WITHOUT existingProjectId and ZERO orphan tasks!
    const taskCountBeforePrivDup = await withAdmin(async (c) => {
      const r = await c.query<{ cnt: string }>('SELECT count(*)::text AS cnt FROM ludy_kernel.task WHERE org_id = $1', [
        orgId,
      ]);
      return Number(r.rows[0]?.cnt ?? 0);
    });
    let privDupErr: unknown = null;
    try {
      await exec(rtFull, memberB.userId, orgId, 'projects.project.create_from_crm_quote', {
        quoteId: privQuote.id,
        builtinKey: 'client-contract-delivery',
      });
    } catch (err) {
      privDupErr = err;
    }
    expect(privDupErr).toBeInstanceOf(DomainError);
    expect((privDupErr as DomainError).code).toBe('PROJECT_CRM_QUOTE_ALREADY_LINKED');
    expect((privDupErr as DomainError).status).toBe(409);
    expect((privDupErr as DomainError).details).toBeUndefined();

    const taskCountAfterPrivDup = await withAdmin(async (c) => {
      const r = await c.query<{ cnt: string }>('SELECT count(*)::text AS cnt FROM ludy_kernel.task WHERE org_id = $1', [
        orgId,
      ]);
      return Number(r.rows[0]?.cnt ?? 0);
    });
    expect(taskCountAfterPrivDup).toBe(taskCountBeforePrivDup);

    // 4. Reverse lookup projects.project.by_crm_source respects private RLS and cross-org isolation.
    const lookupAsA = await query<ProjectByCrmSourceResult>(
      rtFull,
      memberA.userId,
      orgId,
      'projects.project.by_crm_source',
      { quoteIds: [acceptedQuote.id, privQuote.id] },
    );
    expect(zProjectByCrmSourceResult.parse(lookupAsA)).toEqual(lookupAsA);
    expect(lookupAsA.projects.map((p) => p.id).sort()).toEqual([kickoff.projectId, privKickoff.projectId].sort());

    const lookupAsB = await query<ProjectByCrmSourceResult>(
      rtFull,
      memberB.userId,
      orgId,
      'projects.project.by_crm_source',
      { quoteIds: [acceptedQuote.id, privQuote.id], dealIds: [privQuote.dealId] },
    );
    expect(lookupAsB.projects.map((p) => p.id)).toEqual([kickoff.projectId]);

    const lookupAsOutsider = await query<ProjectByCrmSourceResult>(
      rtFull,
      outsider.userId,
      otherOrgId,
      'projects.project.by_crm_source',
      { quoteIds: [acceptedQuote.id], dealIds: [acceptedQuote.dealId] },
    );
    expect(lookupAsOutsider.projects).toEqual([]);

    // Cross-org kickoff using Org 1's quote fails closed (404 from CRM query).
    await expect(
      exec(rtFull, outsider.userId, otherOrgId, 'projects.project.create_from_crm_quote', {
        quoteId: acceptedQuote.id,
      }),
    ).rejects.toMatchObject({ code: 'QUOTE_NOT_FOUND', status: 404 });

    // Cross-org party verification: quote pointing to another org's party fails closed.
    const badPartyQuote = makeQuote({
      orgId,
      partyId: otherPartyId,
      status: 'accepted',
    });
    await expect(
      exec(rtFull, owner.userId, orgId, 'projects.project.create_from_crm_quote', {
        quoteId: badPartyQuote.id,
      }),
    ).rejects.toMatchObject({ status: 404 });

    // 5. Quote status gating: draft/declined/superseded refused (409); sent requires completed eSign or allowSentQuote.
    for (const badStatus of ['draft', 'declined', 'superseded'] as const) {
      const q = makeQuote({ orgId, partyId: clientPartyId, status: badStatus });
      await expect(
        exec(rtFull, owner.userId, orgId, 'projects.project.create_from_crm_quote', {
          quoteId: q.id,
          allowSentQuote: true,
        }),
      ).rejects.toMatchObject({ code: 'PROJECT_CRM_QUOTE_INVALID_STATUS', status: 409 });
    }

    const sentQuotePlain = makeQuote({ orgId, partyId: clientPartyId, status: 'sent' });
    await expect(
      exec(rtFull, owner.userId, orgId, 'projects.project.create_from_crm_quote', {
        quoteId: sentQuotePlain.id,
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_CRM_QUOTE_INVALID_STATUS', status: 409 });

    // Expired sent quote refused even with allowSentQuote: true.
    const expiredSentQuote = makeQuote({
      orgId,
      partyId: clientPartyId,
      status: 'sent',
      expired: true,
    });
    await expect(
      exec(rtFull, owner.userId, orgId, 'projects.project.create_from_crm_quote', {
        quoteId: expiredSentQuote.id,
        allowSentQuote: true,
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_CRM_QUOTE_INVALID_STATUS', status: 409 });

    // Sent quote with pre-send completed eSign envelope (createdAt < sentAt) is refused.
    const preSendQuote = makeQuote({
      orgId,
      partyId: clientPartyId,
      status: 'sent',
      sentAt: '2027-06-10T10:00:00.000Z',
    });
    signEnvelopeStore.set(`crm_quote:${preSendQuote.id}`, {
      orgId,
      items: [
        {
          sourceId: preSendQuote.id,
          envelopeId: randomUUID(),
          title: 'Pre-send stale envelope',
          status: 'completed',
          sealStatus: 'sealed',
          certificateCode: 'SIGN-2027-OLD',
          completedAt: '2027-06-09T12:00:00.000Z',
          signerCount: 1,
          signedCount: 1,
          createdAt: '2027-06-09T09:00:00.000Z',
          updatedAt: '2027-06-09T12:00:00.000Z',
          stale: false,
        },
      ],
    });
    await expect(
      exec(rtFull, owner.userId, orgId, 'projects.project.create_from_crm_quote', {
        quoteId: preSendQuote.id,
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_CRM_QUOTE_INVALID_STATUS', status: 409 });

    // Sent quote with allowSentQuote: true succeeds.
    const sentAllowRes = await exec<ProjectCreateFromCrmQuoteResult>(
      rtFull,
      owner.userId,
      orgId,
      'projects.project.create_from_crm_quote',
      {
        quoteId: sentQuotePlain.id,
        allowSentQuote: true,
      },
    );
    expect(sentAllowRes.crmQuoteId).toBe(sentQuotePlain.id);

    // Sent quote with completed eSign envelope succeeds without allowSentQuote.
    const sentQuoteSigned = makeQuote({
      orgId,
      partyId: clientPartyId,
      status: 'sent',
      sentAt: '2027-06-10T08:00:00.000Z',
      subtotal: '',
      total: '18500000',
      tainted: true,
    });
    signEnvelopeStore.set(`crm_quote:${sentQuoteSigned.id}`, {
      orgId,
      items: [
        {
          sourceId: sentQuoteSigned.id,
          envelopeId: randomUUID(),
          title: 'Ky bao gia Minh Phat',
          status: 'completed',
          sealStatus: 'sealed',
          certificateCode: 'SIGN-2027-001',
          completedAt: '2027-06-10T09:30:00.000Z',
          signerCount: 1,
          signedCount: 1,
          createdAt: '2027-06-10T09:00:00.000Z',
          updatedAt: '2027-06-10T09:30:00.000Z',
          stale: false,
        },
      ],
    });
    const customTpl = await exec<{ templateId: string }>(
      rtFull,
      owner.userId,
      orgId,
      'projects.template.create',
      {
        name: 'Mau Trien khai Nhanh',
        tasks: [{ title: 'Khoi tao repo du an', dueOffsetDays: 2 }],
      },
    );
    const signedRes = await exec<ProjectCreateFromCrmQuoteResult>(
      rtFull,
      owner.userId,
      orgId,
      'projects.project.create_from_crm_quote',
      {
        quoteId: sentQuoteSigned.id,
        templateId: customTpl.templateId,
        createMilestonesFromLines: true,
        selectedLineNos: [1],
      },
    );
    expect(signedRes.budgetAmount).toBe('18500000.00');
    expect(signedRes.createdMilestonesCount).toBe(1);
    expect(signedRes.taskIds).toHaveLength(1);
    // Verify tainted flag propagated from quote to created kernel task.
    await withAdmin(async (c) => {
      const { rows } = await c.query<{ tainted: boolean }>(
        'SELECT tainted FROM ludy_kernel.task WHERE org_id = $1 AND id = $2',
        [orgId, signedRes.taskIds[0]],
      );
      expect(rows[0]?.tainted).toBe(true);
    });

    // Invalid selectedLineNos and mismatched salesOrderId rejected with 422.
    const extraQuote = makeQuote({ orgId, partyId: clientPartyId, status: 'accepted' });
    const cancelledOrder = makeSalesOrder({ orgId, quote: extraQuote, status: 'cancelled' });
    await expect(
      exec(rtFull, owner.userId, orgId, 'projects.project.create_from_crm_quote', {
        quoteId: extraQuote.id,
        salesOrderId: cancelledOrder.id,
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_CRM_SALES_ORDER_MISMATCH', status: 422 });
    await expect(
      exec(rtFull, owner.userId, orgId, 'projects.project.create_from_crm_quote', {
        quoteId: extraQuote.id,
        createMilestonesFromLines: true,
        selectedLineNos: [2], // line 2 is a text line, not an item line
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_CRM_QUOTE_LINE_NOT_FOUND', status: 422 });

    // 6. CRM app uninstalled & org app disabled fail closed (MODULE_OFF 404).
    await expect(
      exec(rtNoCrm, owner.userId, orgId, 'projects.project.create_from_crm_quote', {
        quoteId: extraQuote.id,
      }),
    ).rejects.toMatchObject({ code: 'MODULE_OFF', status: 404 });

    await rtFull.execute(
      'kernel.org.set_app',
      { module: 'crm', enabled: false },
      { actor: asMfa(owner.userId), orgId, idempotencyKey: randomUUID() },
    );
    await expect(
      exec(rtFull, owner.userId, orgId, 'projects.project.create_from_crm_quote', {
        quoteId: extraQuote.id,
      }),
    ).rejects.toMatchObject({ code: 'MODULE_OFF', status: 404 });
    await rtFull.execute(
      'kernel.org.set_app',
      { module: 'crm', enabled: true },
      { actor: asMfa(owner.userId), orgId, idempotencyKey: randomUUID() },
    );

    // 7. Authorization: viewer cannot run kickoff (403), viewer cannot be owner (422), agent cannot run kickoff (403).
    await expect(
      exec(rtFull, viewer.userId, orgId, 'projects.project.create_from_crm_quote', {
        quoteId: extraQuote.id,
      }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      exec(rtFull, owner.userId, orgId, 'projects.project.create_from_crm_quote', {
        quoteId: extraQuote.id,
        ownerUserId: viewer.userId,
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_OWNER_FORBIDDEN', status: 422 });

    const agentActor = await seedAgentAndRun(orgId, owner.userId);
    await expect(
      rtFull.execute(
        'projects.project.create_from_crm_quote',
        { quoteId: extraQuote.id },
        { actor: agentActor, orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ status: 403 });

    // 8. DB CHECK constraint project_template_no_crm_source_ck rejects linking CRM IDs on template rows.
    await expect(
      withAdmin(async (c) => {
        await c.query(
          `UPDATE ludy_projects.project SET crm_quote_id = $1 WHERE org_id = $2 AND id = $3`,
          [randomUUID(), orgId, customTpl.templateId],
        );
      }),
    ).rejects.toThrow(/project_template_no_crm_source_ck/);

    // 9. Reverse lookup bounds check (> 50 IDs refused).
    const tooManyIds = Array.from({ length: 51 }, () => randomUUID());
    await expect(
      query(rtFull, owner.userId, orgId, 'projects.project.by_crm_source', { quoteIds: tooManyIds }),
    ).rejects.toMatchObject({ code: 'VALIDATION', status: 422 });

    // 10. Non-VND USD quote persists budgetCurrency='USD' on project and billingCurrency='USD' on milestones,
    // while unsupported currencies (e.g. JPY) reject with 422 PROJECT_BUDGET_CURRENCY_UNSUPPORTED (#11549).
    const usdQuote = makeQuote({
      orgId,
      partyId: clientPartyId,
      status: 'accepted',
      currency: 'USD',
      dealTitle: 'US SaaS Onboarding',
      subtotal: '1000',
      total: '1000',
      lines: [
        {
          lineNo: 1,
          kind: 'item',
          description: 'Discovery',
          unit: 'pkg',
          quantity: '1',
          unitPrice: '400',
          discountPercent: '0',
          vatRate: '0%',
          amount: '400',
          vatAmount: '0',
          stockItemId: null,
          optional: false,
          selected: true,
        },
        {
          lineNo: 2,
          kind: 'item',
          description: 'Rollout',
          unit: 'pkg',
          quantity: '1',
          unitPrice: '600',
          discountPercent: '0',
          vatRate: '0%',
          amount: '600',
          vatAmount: '0',
          stockItemId: null,
          optional: false,
          selected: true,
        },
      ],
    });
    const usdKickoff = await exec<ProjectCreateFromCrmQuoteResult>(
      rtFull,
      owner.userId,
      orgId,
      'projects.project.create_from_crm_quote',
      {
        quoteId: usdQuote.id,
        createMilestonesFromLines: true,
      },
    );
    expect(usdKickoff.budgetAmount).toBe('1000.00');
    expect(usdKickoff.budgetCurrency).toBe('USD');
    const usdDetail = await query<ProjectDetail>(rtFull, owner.userId, orgId, 'projects.project.get', {
      id: usdKickoff.projectId,
    });
    expect(usdDetail.budgetCurrency).toBe('USD');
    const usdMilestones = await query<ProjectMilestonesListResult>(
      rtFull,
      owner.userId,
      orgId,
      'projects.milestone.list',
      { projectId: usdKickoff.projectId },
    );
    expect(usdMilestones.milestones).toHaveLength(2);
    expect(usdMilestones.milestones.every((m) => m.billingCurrency === 'USD')).toBe(true);

    const jpyQuote = makeQuote({
      orgId,
      partyId: clientPartyId,
      status: 'accepted',
      currency: 'JPY',
      subtotal: '100000',
      total: '100000',
    });
    await expect(
      exec(rtFull, owner.userId, orgId, 'projects.project.create_from_crm_quote', {
        quoteId: jpyQuote.id,
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_BUDGET_CURRENCY_UNSUPPORTED', status: 422 });
  }, 120_000);
});
