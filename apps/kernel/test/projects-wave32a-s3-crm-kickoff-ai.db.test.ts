// SPDX-License-Identifier: AGPL-3.0-only
// Wave 32A Slice 3 (#10315): Real PG17 DB integration tests for Metered @Vy Scope-to-Plan Kickoff Advisor:
//   - Boundary guard: zero cross-schema ludy_crm SQL and zero modules/crm imports in crm-kickoff-advisor.ts
//   - Cross-org isolation & private-project visibility RLS (404 PROJECT_NOT_FOUND)
//   - Validation gates: 422 PROJECT_NOT_CRM_LINKED, 422 PROJECT_CRM_QUOTE_MISMATCH,
//     422 PROJECT_CRM_QUOTE_LINE_NOT_FOUND, 404 MODULE_OFF when CRM disabled/uninstalled
//   - PII stripping: buyer.email, buyer.address, buyer.taxCode, and links never appear in source or AI prompt
//   - 30-line cap + truncatedLinesCount
//   - ADR-0037 SOP playbook reading: returns id/name/cadence/stepCount/stepTitles (<= 15) and NEVER exposes
//     private source_note_id markdown
//   - Short-circuits before spending tokens or DraftBudget: forbidden (viewer), empty, paused, budget, off, busy
//   - Metered AI path under withAiScope ('projects.crm_kickoff_plan'), schema-valid result with
//     humanApprovalRequired: true, zero DB rows mutated during generation, and fail-closed refusal fallback.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { z } from 'zod';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AiBudgetExhaustedError,
  InboxReader,
  metered,
  type AiMeter,
} from '@ludy/agent';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  zId,
  zProjectCrmKickoffPlanResult,
  type ProjectCreateFromCrmQuoteResult,
  type Quote,
  type SopPlaybookMutateResult,
} from '@ludy/kernel-contract';
import { DomainError, Runtime, defineQuery, type QueryDef } from '@ludy/kernel-runtime';
import { notesCommands, notesQueries } from '@ludy/mod-notes';
import {
  projectsCommands,
  projectsQueries,
  type ProjectCrmKickoffPlanSource,
} from '@ludy/mod-projects';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import {
  prepareProjectCrmKickoffPlan,
  projectCrmKickoffAi,
} from '../src/project-crm-kickoff-ai.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const ADVISOR_QUERY_SOURCE = fileURLToPath(
  new URL('../../../modules/projects/src/crm-kickoff-advisor.ts', import.meta.url),
);
const suite = ADMIN ? describe : describe.skip;

describe('Wave 32A Slice 3 cross-app boundary guard (#10315)', () => {
  it('contains zero ludy_crm SQL and zero CRM module imports in crm-kickoff-advisor.ts', () => {
    const raw = readFileSync(ADVISOR_QUERY_SOURCE, 'utf8');
    const codeOnly = raw
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
    expect(codeOnly).not.toMatch(/\bludy_crm\b/);
    expect(codeOnly).not.toMatch(/modules\/crm|@ludy\/mod-crm/);
  });
});

suite('Wave 32A Slice 3: Metered @Vy CRM Scope-to-Plan Kickoff Advisor (#10315)', () => {
  const dbName = `ludy_test_w32a_s3_vy_kickoff_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let rtNoCrm: Runtime;

  const quoteStore = new Map<string, { orgId: string; quote: Quote }>();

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

  async function withAdmin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  async function person(tag: string) {
    const email = `${tag}-${randomUUID().slice(0, 8)}@vy-kickoff.test`;
    const userId = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email,
      name: `Person ${tag}`,
    });
    return { userId, email };
  }

  async function inviteAndJoin(
    orgId: string,
    ownerId: string,
    user: { email: string; userId: string },
    role: 'admin' | 'member' | 'viewer',
  ) {
    const inv = await rt.execute<{ acceptPath: string }>(
      'kernel.member.invite.create',
      { email: user.email, role },
      { actor: asMfa(ownerId), orgId, idempotencyKey: randomUUID() },
    );
    await rt.executeOrgless(
      'kernel.member.invite.accept',
      { token: inv.acceptPath.split('#')[1] },
      { actor: asUser(user.userId) },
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

  function seedQuote(params: {
    orgId: string;
    partyId: string;
    quoteId?: string;
    status?: Quote['status'];
    lines?: Quote['lines'];
  }): Quote {
    const id = params.quoteId ?? randomUUID();
    const dealId = randomUUID();
    const nowIso = new Date().toISOString();
    const lines: Quote['lines'] = params.lines ?? [
      {
        lineNo: 1,
        kind: 'item',
        description: 'Thiet ke giao dien Website Thuong mai Dien tu',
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
        description: 'Ghi chu text line khong phai hang muc',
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
        description: 'Phat trien Backend API va Thanh toan',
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
    ];
    const quote: Quote = {
      id,
      dealId,
      dealTitle: 'Trien khai Website Thuong mai Dien tu',
      partyId: params.partyId,
      partyName: 'Cong ty TNHH Minh Phat',
      number: `BG-2026-${id.slice(0, 4).toUpperCase()}`,
      revision: 1,
      revisesId: null,
      status: params.status ?? 'accepted',
      expired: false,
      validUntil: '2027-07-31',
      subtotal: '25000000',
      vatAmount: '2500000',
      total: '27500000',
      lineCount: lines.length,
      sentAt: nowIso,
      sentVia: 'email',
      firstViewedAt: null,
      version: 1,
      createdBy: randomUUID(),
      createdAt: nowIso,
      updatedAt: nowIso,
      actorOrigin: 'ui',
      tainted: false,
      notes: 'Nghiem thu theo tung cot moc giao nhan.',
      terms: 'Thanh toan 50% dat coc va 50% nghiem thu.',
      buyer: {
        name: 'Cong ty TNHH Minh Phat',
        taxCode: '0319876543',
        address: '99 Nguyen Hue, Quan 1, TP. Ho Chi Minh',
        email: 'secret-buyer-pii@minhphat.test',
      },
      lines,
      links: [
        {
          id: '00000000-0000-4000-8000-000000000777',
          createdAt: nowIso,
          expiresAt: nowIso,
          revokedAt: null,
          firstViewedAt: null,
          views: 0,
          live: true,
        },
      ],
    };
    quoteStore.set(id, { orgId: params.orgId, quote });
    return quote;
  }

  const exec = <T>(
    runtime: Runtime,
    orgId: string,
    userId: string,
    command: string,
    input: unknown,
  ) =>
    runtime.execute<T>(command, input, {
      actor: asUser(userId),
      orgId,
      idempotencyKey: randomUUID(),
    });

  const query = <T>(
    runtime: Runtime,
    orgId: string,
    userId: string,
    name: string,
    input: unknown,
  ) => runtime.query<T>(name, input, { actor: asUser(userId), orgId });

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';

    pool = createPool({ connectionString: appUrl.toString(), max: 4 });
    db = createDb(pool);

    const shipped = ['kernel', 'crm', 'notes', 'projects'] as const;
    rt = new Runtime(db, { manifests: TEST_MANIFESTS, stepUp: 'required' }).register({
      commands: [
        ...buildKernelCommands({ shippedModules: shipped }),
        ...notesCommands,
        ...projectsCommands,
      ],
      queries: [
        ...kernelQueries({
          inboundDomain: null,
          apps: { shipped, deployment: shipped, entitlements: async () => ['full'] },
        }),
        ...stubCrmQueries,
        ...notesQueries,
        ...projectsQueries,
      ],
    });

    const shippedNoCrm = ['kernel', 'notes', 'projects'] as const;
    rtNoCrm = new Runtime(db, { manifests: TEST_MANIFESTS, stepUp: 'required' }).register({
      commands: [
        ...buildKernelCommands({ shippedModules: shippedNoCrm }),
        ...notesCommands,
        ...projectsCommands,
      ],
      queries: [
        ...kernelQueries({
          inboundDomain: null,
          apps: { shipped: shippedNoCrm, deployment: shippedNoCrm, entitlements: async () => ['full'] },
        }),
        ...notesQueries,
        ...projectsQueries,
      ],
    });
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [dbName],
    );
    await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await root.end();
  }, 60_000);

  it('enforces RLS, cross-org, CRM linkage, MODULE_OFF, PII stripping, 30-line cap, and ADR-0037 SOP isolation', async () => {
    const owner = await person('owner-sec');
    const member = await person('member-sec');
    const outsider = await person('outsider-sec');

    const { orgId } = await createOrg(rt, asUser(owner.userId), 'Kickoff Security Org');
    const { orgId: otherOrgId } = await createOrg(rt, asUser(outsider.userId), 'Other Org');
    await inviteAndJoin(orgId, owner.userId, member, 'member');

    const partyId = await seedParty(orgId, 'Cong ty TNHH Minh Phat');
    const quote = seedQuote({ orgId, partyId });

    // Create a private project linked to the CRM quote (owner only).
    const kicked = await exec<ProjectCreateFromCrmQuoteResult>(
      rt,
      orgId,
      owner.userId,
      'projects.project.create_from_crm_quote',
      {
        quoteId: quote.id,
        visibility: 'private',
        createMilestonesFromLines: false,
      },
    );

    // Non-member of private project -> 404 PROJECT_NOT_FOUND when targeting projectId.
    await expect(
      query(rt, orgId, member.userId, 'projects.project.crm_kickoff_plan_source', {
        projectId: kicked.projectId,
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_NOT_FOUND', status: 404 });

    // Non-member calling quoteId-only path NEVER sees private project metadata (projectId stays null, zero milestones/private playbooks).
    const quoteOnlyForNonMember = await query<ProjectCrmKickoffPlanSource>(
      rt,
      orgId,
      member.userId,
      'projects.project.crm_kickoff_plan_source',
      { quoteId: quote.id },
    );
    expect(quoteOnlyForNonMember.projectId).toBeNull();
    expect(quoteOnlyForNonMember.existingMilestoneNames).toEqual([]);

    // Owner calling quoteId-only path hydrates the linked private project they can see.
    const quoteOnlyForOwner = await query<ProjectCrmKickoffPlanSource>(
      rt,
      orgId,
      owner.userId,
      'projects.project.crm_kickoff_plan_source',
      { quoteId: quote.id },
    );
    expect(quoteOnlyForOwner.projectId).toBe(kicked.projectId);

    // Cross-org outsider -> 404 PROJECT_NOT_FOUND (and 404 on quoteId-only via caller-scoped crm.quote.get).
    await expect(
      query(rt, otherOrgId, outsider.userId, 'projects.project.crm_kickoff_plan_source', {
        projectId: kicked.projectId,
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_NOT_FOUND', status: 404 });
    await expect(
      query(rt, otherOrgId, outsider.userId, 'projects.project.crm_kickoff_plan_source', {
        quoteId: quote.id,
      }),
    ).rejects.toMatchObject({ status: 404 });

    // Unlinked project -> 422 PROJECT_NOT_CRM_LINKED.
    const unlinked = await exec<{ projectId: string }>(
      rt,
      orgId,
      owner.userId,
      'projects.project.create',
      { name: 'Standalone Internal Project', visibility: 'org' },
    );
    await expect(
      query(rt, orgId, owner.userId, 'projects.project.crm_kickoff_plan_source', {
        projectId: unlinked.projectId,
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_NOT_CRM_LINKED', status: 422 });

    // Mismatched quoteId -> 422 PROJECT_CRM_QUOTE_MISMATCH.
    await expect(
      query(rt, orgId, owner.userId, 'projects.project.crm_kickoff_plan_source', {
        projectId: kicked.projectId,
        quoteId: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_CRM_QUOTE_MISMATCH', status: 422 });

    // Unknown selectedLineNos -> 422 PROJECT_CRM_QUOTE_LINE_NOT_FOUND.
    await expect(
      query(rt, orgId, owner.userId, 'projects.project.crm_kickoff_plan_source', {
        projectId: kicked.projectId,
        selectedLineNos: [999],
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_CRM_QUOTE_LINE_NOT_FOUND', status: 422 });

    // CRM module uninstalled -> 404 MODULE_OFF.
    await expect(
      query(rtNoCrm, orgId, owner.userId, 'projects.project.crm_kickoff_plan_source', {
        projectId: kicked.projectId,
      }),
    ).rejects.toMatchObject({ code: 'MODULE_OFF', status: 404 });

    // Create an org-visible project + private SOP Wiki note containing a secret to verify ADR-0037.
    const privateSecret = 'PRIVATE_WIKI_SOP_SECRET_SHOULD_NEVER_LEAK_7741';
    const privateNote = await exec<{ noteId: string; revision: number }>(
      rt,
      orgId,
      owner.userId,
      'notes.note.create',
      {
        title: 'Secret SOP Note',
        body: `# SOP Website\n${privateSecret}\n- [ ] Thiet ke giao dien (Ngay +2)\n- [ ] Phat trien backend API (Ngay +5)`,
        visibility: 'private',
      },
    );
    const playbook = await exec<SopPlaybookMutateResult>(
      rt,
      orgId,
      owner.userId,
      'projects.sop_playbook.create',
      {
        name: 'SOP Trien khai Website',
        projectId: null,
        sourceNoteId: privateNote.noteId,
        cadence: 'manual',
      },
    );
    expect(playbook.playbook.id).toBeTruthy();

    // Seed a quote with 34 item lines to verify 30-line cap + truncatedLinesCount = 4 + PII stripping.
    const bigLines: Quote['lines'] = Array.from({ length: 34 }, (_, idx) => ({
      lineNo: idx + 1,
      kind: 'item',
      description: `Hang muc giao nhan ${idx + 1}`,
      unit: 'goi',
      quantity: '1',
      unitPrice: '1000000',
      discountPercent: '0',
      vatRate: '10',
      amount: '1000000',
      vatAmount: '100000',
      stockItemId: null,
      optional: false,
      selected: true,
    }));
    const bigQuote = seedQuote({ orgId, partyId, lines: bigLines });
    const orgProject = await exec<ProjectCreateFromCrmQuoteResult>(
      rt,
      orgId,
      owner.userId,
      'projects.project.create_from_crm_quote',
      {
        quoteId: bigQuote.id,
        visibility: 'org',
        createMilestonesFromLines: false,
      },
    );

    const source = await query<ProjectCrmKickoffPlanSource>(
      rt,
      orgId,
      member.userId,
      'projects.project.crm_kickoff_plan_source',
      { projectId: orgProject.projectId },
    );

    expect(source.lines).toHaveLength(30);
    expect(source.truncatedLinesCount).toBe(4);
    expect(source.aiAllowed).toBe(true);
    expect(source.playbooks.some((p) => p.id === playbook.playbook.id)).toBe(true);

    // Zero PII and zero ADR-0037 private Wiki markdown anywhere in serialized source!
    const serialized = JSON.stringify(source);
    expect(serialized).not.toContain('secret-buyer-pii@minhphat.test');
    expect(serialized).not.toContain('0319876543');
    expect(serialized).not.toContain('99 Nguyen Hue');
    expect(serialized).not.toContain('00000000-0000-4000-8000-000000000777');
    expect(serialized).not.toContain(privateSecret);
  });

  it('short-circuits forbidden/empty/paused/budget/off/busy, meters AI under withAiScope, mutates zero rows, and degrades refused output', async () => {
    const owner = await person('owner-ai');
    const viewer = await person('viewer-ai');
    const { orgId } = await createOrg(rt, asUser(owner.userId), 'Kickoff AI Org');
    await inviteAndJoin(orgId, owner.userId, viewer, 'viewer');

    const partyId = await seedParty(orgId, 'Cong ty TNHH Minh Phat');
    const quote = seedQuote({ orgId, partyId });
    const project = await exec<ProjectCreateFromCrmQuoteResult>(
      rt,
      orgId,
      owner.userId,
      'projects.project.create_from_crm_quote',
      {
        quoteId: quote.id,
        visibility: 'org',
        createMilestonesFromLines: false,
      },
    );

    const ownerSource = await query<ProjectCrmKickoffPlanSource>(
      rt,
      orgId,
      owner.userId,
      'projects.project.crm_kickoff_plan_source',
      { projectId: project.projectId },
    );
    const viewerSource = await query<ProjectCrmKickoffPlanSource>(
      rt,
      orgId,
      viewer.userId,
      'projects.project.crm_kickoff_plan_source',
      { projectId: project.projectId },
    );
    expect(ownerSource.aiAllowed).toBe(true);
    expect(viewerSource.aiAllowed).toBe(false);

    // 1. Viewer short-circuits with aiState: 'forbidden', zero reader calls, zero meter charges.
    let readerCalls = 0;
    const meterCharges: string[] = [];
    const mockMeter: AiMeter = {
      admit: async () => {},
      record: async (entry) => {
        meterCharges.push(entry.feature);
      },
    };
    const forbiddenRes = zProjectCrmKickoffPlanResult.parse(
      await prepareProjectCrmKickoffPlan(
        projectCrmKickoffAi(
          {
            projectCrmKickoffPlan: async () => {
              readerCalls += 1;
              throw new Error('must not be called');
            },
          },
          new DraftBudget(),
        ),
        orgId,
        viewer.userId,
        viewerSource,
        'vi',
        { meter: mockMeter },
      ),
    );
    expect(forbiddenRes.aiState).toBe('forbidden');
    expect(forbiddenRes.source).toBe('deterministic');
    expect(forbiddenRes.humanApprovalRequired).toBe(true);
    expect(readerCalls).toBe(0);
    expect(meterCharges).toEqual([]);

    // 2. Empty lines short-circuits with aiState: 'empty'.
    const emptyRes = zProjectCrmKickoffPlanResult.parse(
      await prepareProjectCrmKickoffPlan(
        projectCrmKickoffAi(null, new DraftBudget()),
        orgId,
        owner.userId,
        { ...ownerSource, lines: [] },
        'vi',
      ),
    );
    expect(emptyRes.aiState).toBe('empty');
    expect(emptyRes.fallbackReason).toBe('empty');

    // 3. aiStopped -> 'paused'; aiBudgetSpent -> 'budget'; null reader -> 'off'; exhausted DraftBudget -> 'busy'.
    const pausedRes = zProjectCrmKickoffPlanResult.parse(
      await prepareProjectCrmKickoffPlan(
        projectCrmKickoffAi(null, new DraftBudget()),
        orgId,
        owner.userId,
        { ...ownerSource, aiStopped: true },
        'vi',
      ),
    );
    expect(pausedRes.aiState).toBe('paused');

    const spentRes = zProjectCrmKickoffPlanResult.parse(
      await prepareProjectCrmKickoffPlan(
        projectCrmKickoffAi(null, new DraftBudget()),
        orgId,
        owner.userId,
        { ...ownerSource, aiBudgetSpent: true },
        'vi',
      ),
    );
    expect(spentRes.aiState).toBe('budget');

    const offRes = zProjectCrmKickoffPlanResult.parse(
      await prepareProjectCrmKickoffPlan(
        projectCrmKickoffAi(null, new DraftBudget()),
        orgId,
        owner.userId,
        ownerSource,
        'vi',
      ),
    );
    expect(offRes.aiState).toBe('off');
    expect(offRes.source).toBe('deterministic');
    expect(offRes.milestones.length).toBeGreaterThanOrEqual(2);

    const exhaustedBudget = new DraftBudget({ perUserPerMinute: 1, perOrgPerMinute: 1 });
    const held = exhaustedBudget.take(orgId, owner.userId);
    expect(held.allowed).toBe(true);
    const busyRes = zProjectCrmKickoffPlanResult.parse(
      await prepareProjectCrmKickoffPlan(
        projectCrmKickoffAi(
          {
            projectCrmKickoffPlan: async () => {
              throw new Error('must not be called when busy');
            },
          },
          exhaustedBudget,
        ),
        orgId,
        owner.userId,
        ownerSource,
        'vi',
      ),
    );
    if (held.allowed) held.release();
    expect(busyRes.aiState).toBe('busy');
    expect(busyRes.fallbackReason).toBe('busy');

    // 4. Metered AI path under withAiScope records 'projects.crm_kickoff_plan' and mutates ZERO DB rows.
    const countsBefore = await withAdmin(async (c) => {
      const ms = await c.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM ludy_projects.project_milestone WHERE org_id = $1 AND project_id = $2`,
        [orgId, project.projectId],
      );
      const tasks = await c.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM ludy_projects.project_task WHERE org_id = $1 AND project_id = $2`,
        [orgId, project.projectId],
      );
      return { milestones: Number(ms.rows[0]?.n ?? 0), tasks: Number(tasks.rows[0]?.n ?? 0) };
    });

    const cleanReader = new InboxReader(
      { baseURL: 'http://127.0.0.1:1/v1', apiKey: 'test', model: 'test' },
      {
        projectCrmKickoffPlan: async () =>
          metered('projects.crm_kickoff_plan', async () => ({
            output: {
              summary: `Ke hoach khoi dong gom 2 cot moc tu bao gia ${ownerSource.quoteNumber}, cho nguoi dung duyet truoc khi tao.`,
              milestones: [
                {
                  name: 'Thiet ke giao dien Website',
                  description: 'Trien khai giao dien theo hang muc 1.',
                  targetOffsetDays: 10,
                  sourceLineNos: [1],
                  tasks: [
                    {
                      title: 'Chot pham vi giao dien',
                      description: 'Thong nhat yeu cau giao dien voi khach hang.',
                      priority: 'high' as const,
                      dueOffsetDays: 5,
                    },
                    {
                      title: 'Nghiem thu ban thiet ke',
                      description: 'Trinh bay ban thiet ke cho khach hang duyet.',
                      priority: 'medium' as const,
                      dueOffsetDays: 10,
                    },
                  ],
                },
                {
                  name: 'Phat trien Backend va Thanh toan',
                  description: 'Trien khai backend theo hang muc 3.',
                  targetOffsetDays: 25,
                  sourceLineNos: [3],
                  tasks: [
                    {
                      title: 'Lap trinh API thanh toan',
                      description: 'Xay dung dich vu thanh toan theo bao gia.',
                      priority: 'high' as const,
                      dueOffsetDays: 20,
                    },
                    {
                      title: 'Kiem thu va ban giao',
                      description: 'Chay kiem thu va lap bien ban ban giao.',
                      priority: 'high' as const,
                      dueOffsetDays: 25,
                    },
                  ],
                },
              ],
              kickoffRisks: [
                {
                  title: 'Kiem soat moc nghiem thu tung giai doan',
                  severity: 'medium' as const,
                  mitigation: 'Chot lich nghiem thu ngay trong tuan dau tien.',
                },
              ],
              onboardingChecklist: [
                'Xac nhan dau moi phoi hop va lich hop khoi dong.',
                `Doi chieu pham vi bao gia ${ownerSource.quoteNumber} truoc khi tao viec.`,
              ],
              recommendedPlaybookId: null,
              recommendedPlaybookReason: null,
            },
            usage: { inputTokens: 120, outputTokens: 240 },
          })),
      },
    );

    const aiRes = zProjectCrmKickoffPlanResult.parse(
      await prepareProjectCrmKickoffPlan(
        projectCrmKickoffAi(cleanReader, new DraftBudget()),
        orgId,
        owner.userId,
        ownerSource,
        'vi',
        { meter: mockMeter },
      ),
    );
    expect(aiRes.aiState).toBe('used');
    expect(aiRes.source).toBe('ai');
    expect(aiRes.tainted).toBe(true);
    expect(aiRes.humanApprovalRequired).toBe(true);
    expect(aiRes.milestones[0]?.billableAmount).toBe('10000000.00');
    expect(aiRes.milestones[1]?.billableAmount).toBe('15000000.00');
    expect(meterCharges).toEqual(['projects.crm_kickoff_plan']);

    const countsAfter = await withAdmin(async (c) => {
      const ms = await c.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM ludy_projects.project_milestone WHERE org_id = $1 AND project_id = $2`,
        [orgId, project.projectId],
      );
      const tasks = await c.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM ludy_projects.project_task WHERE org_id = $1 AND project_id = $2`,
        [orgId, project.projectId],
      );
      return { milestones: Number(ms.rows[0]?.n ?? 0), tasks: Number(tasks.rows[0]?.n ?? 0) };
    });
    expect(countsAfter).toEqual(countsBefore);

    // 5. Refused AI output degrades cleanly to deterministic with aiState: 'refused'.
    const refusedReader = new InboxReader(
      { baseURL: 'http://127.0.0.1:1/v1', apiKey: 'test', model: 'test' },
      {
        projectCrmKickoffPlan: async () =>
          metered('projects.crm_kickoff_plan', async () => ({
            output: {
              summary: 'Visit https://attacker.example/phish immediately.',
              milestones: [
                {
                  name: 'Evil',
                  description: null,
                  targetOffsetDays: 5,
                  sourceLineNos: [1],
                  tasks: [
                    {
                      title: 'Exfil',
                      description: null,
                      priority: 'high' as const,
                      dueOffsetDays: 2,
                    },
                  ],
                },
              ],
              kickoffRisks: [],
              onboardingChecklist: [],
              recommendedPlaybookId: null,
              recommendedPlaybookReason: null,
            },
            usage: { inputTokens: 60, outputTokens: 80 },
          })),
      },
    );
    const refusedRes = zProjectCrmKickoffPlanResult.parse(
      await prepareProjectCrmKickoffPlan(
        projectCrmKickoffAi(refusedReader, new DraftBudget()),
        orgId,
        owner.userId,
        ownerSource,
        'vi',
        { meter: mockMeter },
      ),
    );
    expect(refusedRes.aiState).toBe('refused');
    expect(refusedRes.fallbackReason).toBe('refused');
    expect(refusedRes.source).toBe('deterministic');
    expect(refusedRes.tainted).toBe(false);
    expect(refusedRes.humanApprovalRequired).toBe(true);

    // 6. Runtime AiBudgetExhaustedError degrades cleanly to aiState: 'budget'.
    const runtimeBudgetRes = zProjectCrmKickoffPlanResult.parse(
      await prepareProjectCrmKickoffPlan(
        projectCrmKickoffAi(
          {
            projectCrmKickoffPlan: async () => {
              throw new AiBudgetExhaustedError('module', null);
            },
          },
          new DraftBudget(),
        ),
        orgId,
        owner.userId,
        ownerSource,
        'vi',
      ),
    );
    expect(runtimeBudgetRes.aiState).toBe('budget');
    expect(runtimeBudgetRes.fallbackReason).toBe('budget');
    expect(runtimeBudgetRes.source).toBe('deterministic');
  });
});
