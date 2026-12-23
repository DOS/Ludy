// SPDX-License-Identifier: AGPL-3.0-only
// Database integration tests for multiple sales pipelines per org (CRM-2, issue #11938).
// Covers lazy default pipeline bootstrap, CRUD + RBAC, copyFromPipelineId cloning (preserving custom winProbability),
// 5-active-pipeline cap (command + DB trigger), archive safety guards, per-pipeline stage CRUD/reorder isolation,
// deal creation with pipelineId / stageId mismatch checks, cross-pipeline deal moves & archived pipeline refusal,
// per-pipeline & all-pipelines board/list/forecast/analytics rollups, Dy MCP reads/creates, and cross-org isolation.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelManifest, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  DEFAULT_PIPELINE_NAME,
  DEFAULT_PIPELINE_STAGES,
  type Board,
  type Deal,
  type DealAnalytics,
  type DealBulkUpdateResult,
  type DealForecast,
  type PipelineStage,
  type SalesPipeline,
} from '@ludy/kernel-contract';
import { DomainError, Runtime, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmManifest, crmQueries } from '../src/index.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

type PoolHandle = ReturnType<typeof createPool>;

suite('Multiple sales pipelines per org (#11938)', () => {
  const dbName = `ludy_test_crm_pipelines_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: PoolHandle;
  let appPool: PoolHandle;
  let db: Db;
  let rt: Runtime;

  const asUser = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal2',
    mfaAt: Math.floor(Date.now() / 1000),
  });

  const identity = (name: string) =>
    upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@pipelines.test`,
      name: `User ${name}`,
    });

  async function makeOrg() {
    const owner = await identity('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Pipeline Org ${randomUUID().slice(0, 6)}`, undefined, 'team');
    const admin = await identity('admin');
    const member = await identity('member');
    const viewer = await identity('viewer');
    await adminPool.query(
      "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')",
      [orgId, admin, member, viewer],
    );
    return { orgId, owner, admin, member, viewer };
  }

  type OrgCtx = Awaited<ReturnType<typeof makeOrg>>;

  const exec = <T>(o: OrgCtx, name: string, input: unknown, user = o.owner) =>
    rt.execute<T>(name, input, { actor: asUser(user), orgId: o.orgId, idempotencyKey: randomUUID() });

  const query = <T>(o: OrgCtx, name: string, input: unknown, user = o.owner) =>
    rt.query<T>(name, input, { actor: asUser(user), orgId: o.orgId });

  async function makeParty(o: OrgCtx, name = 'Khách hàng A') {
    const res = await exec<{ partyId: string }>(o, 'kernel.party.create', { kind: 'person', name });
    return res.partyId;
  }

  async function grantEngage(o: OrgCtx, userId: string) {
    const id = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind)
       VALUES ($1, $2, $3, $4, 'Dy Test', 'dy.test', ARRAY['ludy.read', 'ludy.engage.write'], $5, now(), now() + interval '30 days', $3, 'company')`,
      [o.orgId, id, userId, `client-${id}`, `oauth-${id}`],
    );
    const actor: UserActor = {
      type: 'user',
      userId,
      aal: 'aal1',
      mcp: { grantId: id, clientId: `client-${id}`, clientName: 'Dy Test', scopes: ['ludy.read', 'ludy.engage.write'], kind: 'company' },
    };
    return { grantId: id, actor };
  }

  beforeAll(async () => {
    if (!ADMIN) return;
    const rootPool = createPool({ connectionString: ADMIN, max: 1, resetOnRelease: false });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();
    const base = new URL(ADMIN);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });
    adminPool = createPool({ connectionString: adminUrl, max: 2, resetOnRelease: false });
    const app = new URL(adminUrl);
    app.username = 'ludy_app';
    app.password = 'test-app-pw';
    appPool = createPool({ connectionString: app.toString(), max: 4 });
    db = createDb(appPool);
    rt = new Runtime(db, { manifests: [kernelManifest.tables, crmManifest.tables] }).register({
      commands: [...kernelCommands, ...crmCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries],
    });
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
    if (!ADMIN) return;
    const rootPool = createPool({ connectionString: ADMIN, max: 1, resetOnRelease: false });
    await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootPool.end();
  });

  it('bootstraps default pipeline lazily, enforces RBAC, clones custom winProbability, enforces 5-active cap, and guards archive', async () => {
    const o = await makeOrg();

    // Empty org starts with no rows until setup or first write.
    expect(await query<SalesPipeline[]>(o, 'crm.pipeline.list', {}, o.viewer)).toEqual([]);

    // Setup creates default pipeline + default stages.
    const defaultStages = await exec<PipelineStage[]>(o, 'crm.pipeline.setup', {});
    expect(defaultStages).toHaveLength(DEFAULT_PIPELINE_STAGES.length);
    const defaultPipelineId = defaultStages[0]!.pipelineId!;
    expect(defaultPipelineId).toBeTruthy();

    const initialList = await query<SalesPipeline[]>(o, 'crm.pipeline.list', {}, o.viewer);
    expect(initialList).toHaveLength(1);
    expect(initialList[0]).toMatchObject({
      id: defaultPipelineId,
      name: DEFAULT_PIPELINE_NAME,
      isDefault: true,
      position: 1,
      archivedAt: null,
      openDealCount: 0,
      stageCount: DEFAULT_PIPELINE_STAGES.length,
    });

    // Member and viewer cannot create, update, or archive pipelines.
    await expect(exec(o, 'crm.pipeline.create', { name: 'Member Pipeline' }, o.member)).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    await expect(exec(o, 'crm.pipeline.create', { name: 'Viewer Pipeline' }, o.viewer)).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    await expect(exec(o, 'crm.pipeline.update', { pipelineId: defaultPipelineId, name: 'Hacked' }, o.member)).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    await expect(exec(o, 'crm.pipeline.archive', { pipelineId: defaultPipelineId }, o.member)).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Customize default pipeline stage + winProbability before cloning.
    const afterAdd = await exec<PipelineStage[]>(o, 'crm.stage.add', { pipelineId: defaultPipelineId, name: 'Khảo sát' }, o.admin);
    const addedStage = afterAdd.find((s) => s.name === 'Khảo sát')!;
    expect(addedStage).toBeDefined();
    const afterProb = await exec<PipelineStage[]>(o, 'crm.stage.set_probability', { stageId: addedStage.id, winProbability: 35 }, o.admin);
    expect(afterProb.find((s) => s.id === addedStage.id)?.winProbability).toBe(35);

    // Admin creates second pipeline copying stages (including custom winProbability) from default pipeline.
    const b2b = await exec<SalesPipeline>(o, 'crm.pipeline.create', { name: 'Bán sỉ B2B', copyFromPipelineId: defaultPipelineId }, o.admin);
    expect(b2b).toMatchObject({ name: 'Bán sỉ B2B', isDefault: false, position: 2, archivedAt: null, stageCount: afterProb.length });

    const b2bStages = await query<PipelineStage[]>(o, 'crm.stage.list', { pipelineId: b2b.id }, o.member);
    expect(b2bStages.map((s) => ({ name: s.name, kind: s.kind, winProbability: s.winProbability }))).toEqual(
      afterProb.map((s) => ({ name: s.name, kind: s.kind, winProbability: s.winProbability })),
    );
    expect(b2bStages.find((s) => s.name === 'Khảo sát')?.winProbability).toBe(35);
    expect(b2bStages.every((s) => s.pipelineId === b2b.id)).toBe(true);

    // Renaming and repositioning work for owner/admin.
    const renamed = await exec<SalesPipeline>(o, 'crm.pipeline.update', { pipelineId: b2b.id, name: 'Dự án B2B', position: 3 }, o.owner);
    expect(renamed).toMatchObject({ id: b2b.id, name: 'Dự án B2B', position: 3 });

    // Create 3 more pipelines to reach the 5-active-pipeline cap (total 5 active).
    const p3 = await exec<SalesPipeline>(o, 'crm.pipeline.create', { name: 'Gia hạn' });
    const p4 = await exec<SalesPipeline>(o, 'crm.pipeline.create', { name: 'Đối tác' });
    const p5 = await exec<SalesPipeline>(o, 'crm.pipeline.create', { name: 'Xuất khẩu' });
    expect([p3.isDefault, p4.isDefault, p5.isDefault]).toEqual([false, false, false]);

    // 6th active pipeline is refused by command (and DB trigger enforces the same cap).
    await expect(exec(o, 'crm.pipeline.create', { name: 'Vượt giới hạn' })).rejects.toMatchObject({ code: 'PIPELINE_LIMIT_REACHED', status: 422 });

    // Default pipeline cannot be archived.
    await expect(exec(o, 'crm.pipeline.archive', { pipelineId: defaultPipelineId })).rejects.toMatchObject({ code: 'PIPELINE_DEFAULT_CANNOT_ARCHIVE', status: 422 });

    // Pipeline with an open deal cannot be archived.
    const partyId = await makeParty(o);
    const dealInP5 = await exec<Deal>(o, 'crm.deal.create', { partyId, title: 'Đơn xuất khẩu 1', amount: '5000000', expectedClose: null, pipelineId: p5.id });
    expect(dealInP5.pipelineId).toBe(p5.id);
    await expect(exec(o, 'crm.pipeline.archive', { pipelineId: p5.id })).rejects.toMatchObject({ code: 'PIPELINE_HAS_OPEN_DEALS', status: 409 });

    // Close the deal (move to p5's Won stage), then archive p5 succeeds.
    const p5Stages = await query<PipelineStage[]>(o, 'crm.stage.list', { pipelineId: p5.id });
    const p5Won = p5Stages.find((s) => s.kind === 'won')!;
    const p5Open = p5Stages.find((s) => s.kind === 'open')!;
    const closedDeal = await exec<Deal>(o, 'crm.deal.move', { dealId: dealInP5.id, stageId: p5Won.id, version: dealInP5.version });

    const archivedP5 = await exec<SalesPipeline>(o, 'crm.pipeline.archive', { pipelineId: p5.id });
    expect(archivedP5.archivedAt).not.toBeNull();

    // Archiving again fails with PIPELINE_ALREADY_ARCHIVED (409); mutating stages/deals in archived pipeline fails with PIPELINE_ARCHIVED (422).
    await expect(exec(o, 'crm.pipeline.archive', { pipelineId: p5.id })).rejects.toMatchObject({ code: 'PIPELINE_ALREADY_ARCHIVED', status: 409 });
    await expect(exec(o, 'crm.pipeline.update', { pipelineId: p5.id, name: 'Đổi tên đã lưu trữ' })).rejects.toMatchObject({ code: 'PIPELINE_ARCHIVED', status: 422 });
    await expect(exec(o, 'crm.stage.add', { pipelineId: p5.id, name: 'Giai đoạn mới' })).rejects.toMatchObject({ code: 'PIPELINE_ARCHIVED', status: 422 });
    await expect(exec(o, 'crm.deal.create', { partyId, title: 'Blocked', amount: '1000', expectedClose: null, pipelineId: p5.id })).rejects.toMatchObject({ code: 'PIPELINE_ARCHIVED', status: 422 });
    await expect(exec(o, 'crm.deal.move', { dealId: closedDeal.id, stageId: p5Open.id, version: closedDeal.version })).rejects.toMatchObject({ code: 'PIPELINE_ARCHIVED', status: 422 });

    // Archived deal can still be moved/reopened into an active pipeline.
    const reopened = await exec<Deal>(o, 'crm.deal.move', { dealId: closedDeal.id, stageId: defaultStages[0]!.id, version: closedDeal.version });
    expect(reopened.pipelineId).toBe(defaultPipelineId);

    // Archived pipeline is hidden by default and visible when includeArchived = true.
    const activeOnly = await query<SalesPipeline[]>(o, 'crm.pipeline.list', {});
    expect(activeOnly.map((p) => p.id)).not.toContain(p5.id);
    expect(activeOnly).toHaveLength(4);
    const withArchived = await query<SalesPipeline[]>(o, 'crm.pipeline.list', { includeArchived: true });
    expect(withArchived.map((p) => p.id)).toContain(p5.id);
    expect(withArchived).toHaveLength(5);

    // After archiving p5, creating a new 5th active pipeline succeeds.
    const p6 = await exec<SalesPipeline>(o, 'crm.pipeline.create', { name: 'Kênh đại lý' });
    expect(p6.archivedAt).toBeNull();
  });

  it('isolates stage CRUD per pipeline, supports cross-pipeline deal moves, and computes per-pipeline + all-pipelines board/forecast/analytics', async () => {
    const o = await makeOrg();
    const partyId = await makeParty(o, 'Công ty Minh Anh');

    const defaultStages = await exec<PipelineStage[]>(o, 'crm.pipeline.setup', {});
    const defaultPipelineId = defaultStages[0]!.pipelineId!;
    const second = await exec<SalesPipeline>(o, 'crm.pipeline.create', { name: 'Dự án Enterprise' });
    const secondStages = await query<PipelineStage[]>(o, 'crm.stage.list', { pipelineId: second.id });

    // Reordering stages in pipeline 2 does not affect pipeline 1 and rejects stages from another pipeline.
    const p2Open = secondStages.filter((s) => s.kind === 'open');
    await expect(
      exec(o, 'crm.stage.reorder', { pipelineId: second.id, stageIds: [defaultStages[0]!.id, ...p2Open.slice(1).map((s) => s.id)] }),
    ).rejects.toBeInstanceOf(DomainError);

    const reorderedP2 = await exec<PipelineStage[]>(o, 'crm.stage.reorder', {
      pipelineId: second.id,
      stageIds: [...p2Open].reverse().map((s) => s.id),
    });
    expect(reorderedP2.filter((s) => s.kind === 'open').map((s) => s.id)).toEqual([...p2Open].reverse().map((s) => s.id));
    expect((await query<PipelineStage[]>(o, 'crm.stage.list', { pipelineId: defaultPipelineId })).filter((s) => s.kind === 'open').map((s) => s.id)).toEqual(
      defaultStages.filter((s) => s.kind === 'open').map((s) => s.id),
    );

    // STAGE_PIPELINE_MISMATCH when pipelineId and stageId belong to different pipelines.
    await expect(
      exec(o, 'crm.deal.create', { partyId, title: 'Mismatch', amount: '1000000', expectedClose: null, pipelineId: defaultPipelineId, stageId: p2Open[0]!.id }),
    ).rejects.toMatchObject({ code: 'STAGE_PIPELINE_MISMATCH', status: 422 });

    // Create deals in both pipelines.
    const d1 = await exec<Deal>(o, 'crm.deal.create', { partyId, title: 'Deal Bán lẻ 1', amount: '1000000', expectedClose: null, pipelineId: defaultPipelineId });
    const d2 = await exec<Deal>(o, 'crm.deal.create', { partyId, title: 'Deal Enterprise 1', amount: '9000000', expectedClose: null, pipelineId: second.id });
    expect(d1.pipelineId).toBe(defaultPipelineId);
    expect(d2.pipelineId).toBe(second.id);

    // Cross-pipeline move: move d1 into pipeline 2's open stage.
    const moved = await exec<Deal>(o, 'crm.deal.move', { dealId: d1.id, stageId: p2Open[0]!.id, version: d1.version });
    expect(moved.pipelineId).toBe(second.id);
    expect(moved.stageId).toBe(p2Open[0]!.id);

    // Move d1 back to pipeline 1 so each pipeline holds one deal for board/forecast/analytics checks.
    const movedBack = await exec<Deal>(o, 'crm.deal.move', { dealId: d1.id, stageId: defaultStages[0]!.id, version: moved.version });
    expect(movedBack.pipelineId).toBe(defaultPipelineId);

    // Board per pipeline only shows that pipeline's deals and stages.
    const boardDefault = await query<Board>(o, 'crm.deal.board', { pipelineId: defaultPipelineId });
    expect(boardDefault.columns.flatMap((c) => c.cards).map((d) => d.id)).toEqual([d1.id]);
    expect(boardDefault.columns.every((c) => c.stage.pipelineId === defaultPipelineId)).toBe(true);

    const boardSecond = await query<Board>(o, 'crm.deal.board', { pipelineId: second.id });
    expect(boardSecond.columns.flatMap((c) => c.cards).map((d) => d.id)).toEqual([d2.id]);
    expect(boardSecond.columns.every((c) => c.stage.pipelineId === second.id)).toBe(true);

    // Forecast per pipeline vs all-pipelines rollup.
    const fcDefault = await query<DealForecast>(o, 'crm.deal.forecast', { pipelineId: defaultPipelineId });
    const fcSecond = await query<DealForecast>(o, 'crm.deal.forecast', { pipelineId: second.id });
    const fcAll = await query<DealForecast>(o, 'crm.deal.forecast', {});
    expect(fcDefault.pipelineId).toBe(defaultPipelineId);
    expect(fcDefault.totals.openCount).toBe(1);
    expect(fcDefault.totals.openValue).toBe('1000000');
    expect(fcSecond.pipelineId).toBe(second.id);
    expect(fcSecond.totals.openCount).toBe(1);
    expect(fcSecond.totals.openValue).toBe('9000000');
    expect(fcAll.pipelineId).toBeNull();
    expect(fcAll.totals.openCount).toBe(2);
    expect(fcAll.totals.openValue).toBe('10000000');

    // Analytics per pipeline vs all-pipelines rollup: funnel stages keep their own pipelineId.
    const anDefault = await query<DealAnalytics>(o, 'crm.deal.analytics', { pipelineId: defaultPipelineId });
    const anSecond = await query<DealAnalytics>(o, 'crm.deal.analytics', { pipelineId: second.id });
    const anAll = await query<DealAnalytics>(o, 'crm.deal.analytics', {});
    expect(anDefault.pipelineId).toBe(defaultPipelineId);
    expect(anDefault.openCount).toBe(1);
    expect(anDefault.funnel.every((f) => f.pipelineId === defaultPipelineId)).toBe(true);
    expect(anSecond.pipelineId).toBe(second.id);
    expect(anSecond.openCount).toBe(1);
    expect(anSecond.funnel.every((f) => f.pipelineId === second.id)).toBe(true);
    expect(anAll.pipelineId).toBeNull();
    expect(anAll.openCount).toBe(2);
    expect(new Set(anAll.funnel.map((f) => f.pipelineId))).toEqual(new Set([defaultPipelineId, second.id]));
  });

  it('supports Dy MCP pipeline reads/creates and enforces strict cross-org tenant isolation', async () => {
    const orgA = await makeOrg();
    const orgB = await makeOrg();
    const partyA = await makeParty(orgA, 'Khách Org A');
    const partyB = await makeParty(orgB, 'Khách Org B');

    await exec<PipelineStage[]>(orgA, 'crm.pipeline.setup', {});
    const pA2 = await exec<SalesPipeline>(orgA, 'crm.pipeline.create', { name: 'Org A B2B' });
    await exec<PipelineStage[]>(orgB, 'crm.pipeline.setup', {});
    const pB2 = await exec<SalesPipeline>(orgB, 'crm.pipeline.create', { name: 'Org B Secret' });

    // Cross-org isolation: orgA cannot list, update, archive, or create deals into orgB's pipeline.
    const listA = await query<SalesPipeline[]>(orgA, 'crm.pipeline.list', { includeArchived: true });
    expect(listA.map((p) => p.id)).not.toContain(pB2.id);
    await expect(exec(orgA, 'crm.pipeline.update', { pipelineId: pB2.id, name: 'Stolen' })).rejects.toMatchObject({ code: 'PIPELINE_NOT_FOUND', status: 404 });
    await expect(exec(orgA, 'crm.pipeline.archive', { pipelineId: pB2.id })).rejects.toMatchObject({ code: 'PIPELINE_NOT_FOUND', status: 404 });
    await expect(exec(orgA, 'crm.deal.create', { partyId: partyA, title: 'Cross-org', amount: '100', expectedClose: null, pipelineId: pB2.id })).rejects.toMatchObject({ code: 'PIPELINE_NOT_FOUND', status: 404 });

    // Dy MCP: crm.mcp.deal_create with optional pipelineId (targeting pA2) and default (omitted), and crm.mcp.deals filtering by pipelineId.
    const { actor: dyActor } = await grantEngage(orgA, orgA.owner);
    const createdDefault = await rt.execute<Deal>(
      'crm.mcp.deal_create',
      { partyId: partyA, title: 'Dy Default Deal', amount: '200000', expectedClose: null },
      { actor: dyActor, orgId: orgA.orgId },
    );
    const createdB2B = await rt.execute<Deal>(
      'crm.mcp.deal_create',
      { partyId: partyA, title: 'Dy B2B Deal', amount: '800000', expectedClose: null, pipelineId: pA2.id },
      { actor: dyActor, orgId: orgA.orgId },
    );
    expect(createdB2B.pipelineId).toBe(pA2.id);
    expect(createdDefault.pipelineId).not.toBe(pA2.id);

    const mcpFiltered = await rt.query<{ pipelines: Array<{ id: string; name: string }>; deals: Array<{ id: string; pipelineId: string }> }>(
      'crm.mcp.deals',
      { pipelineId: pA2.id },
      { actor: dyActor, orgId: orgA.orgId },
    );
    expect(mcpFiltered.pipelines.map((p) => p.id)).toContain(pA2.id);
    expect(mcpFiltered.pipelines.map((p) => p.id)).not.toContain(pB2.id);
    expect(mcpFiltered.deals.map((d) => d.id)).toEqual([createdB2B.id]);

    // Dy MCP cannot call structural pipeline commands (blocked by MCP scope / userOf).
    await expect(
      rt.execute('crm.pipeline.create', { name: 'Dy Unauthorized' }, { actor: dyActor, orgId: orgA.orgId }),
    ).rejects.toBeInstanceOf(DomainError);

    // Org B's own deals stay completely isolated.
    const dealB = await exec<Deal>(orgB, 'crm.deal.create', { partyId: partyB, title: 'Org B Deal', amount: '300000', expectedClose: null, pipelineId: pB2.id });
    expect(dealB.pipelineId).toBe(pB2.id);
    expect((await query<Board>(orgA, 'crm.deal.board', { pipelineId: pA2.id })).columns.flatMap((c) => c.cards).map((d) => d.id)).not.toContain(dealB.id);
  });

  it('preserves closed_at (and lost_reason unless replaced) on cross-pipeline won-to-won and lost-to-lost moves, both single and bulk (#12026)', async () => {
    const o = await makeOrg();
    const partyId = await makeParty(o, 'Công ty Bảo Lưu');

    const p1Stages = await exec<PipelineStage[]>(o, 'crm.pipeline.setup', {});
    const p1Id = p1Stages[0]!.pipelineId!;
    const p1Open = p1Stages.find((s) => s.kind === 'open')!;
    const p1Won = p1Stages.find((s) => s.kind === 'won')!;
    const p1Lost = p1Stages.find((s) => s.kind === 'lost')!;

    const p2 = await exec<SalesPipeline>(o, 'crm.pipeline.create', { name: 'Quy trình B2B' });
    const p2Stages = await query<PipelineStage[]>(o, 'crm.stage.list', { pipelineId: p2.id });
    const p2Open = p2Stages.find((s) => s.kind === 'open')!;
    const p2Won = p2Stages.find((s) => s.kind === 'won')!;
    const p2Lost = p2Stages.find((s) => s.kind === 'lost')!;

    const historicalWonAt = '2026-10-15T08:00:00.000Z';
    const historicalLostAt = '2026-10-10T09:00:00.000Z';

    // --- Single crm.deal.move ---
    const dWon = await exec<Deal>(o, 'crm.deal.create', { partyId, title: 'Single Won', amount: '5000000', expectedClose: null, pipelineId: p1Id });
    const dWonClosed = await exec<Deal>(o, 'crm.deal.move', { dealId: dWon.id, stageId: p1Won.id, version: dWon.version });
    await adminPool.query(`UPDATE ludy_crm.deal SET closed_at = $3::timestamptz WHERE org_id = $1 AND id = $2`, [o.orgId, dWon.id, historicalWonAt]);

    // won -> won cross-pipeline preserves original closed_at (revenue attribution month does not shift).
    const dWonCross = await exec<Deal>(o, 'crm.deal.move', { dealId: dWon.id, stageId: p2Won.id, version: dWonClosed.version });
    expect(dWonCross.pipelineId).toBe(p2.id);
    expect(dWonCross.stageId).toBe(p2Won.id);
    expect(dWonCross.closedAt).toBe(historicalWonAt);
    expect(dWonCross.lostReason).toBeNull();

    // won -> lost cross-pipeline stamps a fresh closed_at and records lostReason.
    const dWonToLost = await exec<Deal>(o, 'crm.deal.move', { dealId: dWon.id, stageId: p1Lost.id, version: dWonCross.version, lostReason: 'Hủy hợp đồng' });
    expect(dWonToLost.stageKind).toBe('lost');
    expect(dWonToLost.closedAt).not.toBe(historicalWonAt);
    expect(dWonToLost.lostReason).toBe('Hủy hợp đồng');

    // lost -> lost cross-pipeline without new lostReason preserves both closed_at and lostReason.
    const dLost = await exec<Deal>(o, 'crm.deal.create', { partyId, title: 'Single Lost', amount: '3000000', expectedClose: null, pipelineId: p1Id });
    const dLostClosed = await exec<Deal>(o, 'crm.deal.move', { dealId: dLost.id, stageId: p1Lost.id, version: dLost.version, lostReason: 'Giá cao' });
    await adminPool.query(`UPDATE ludy_crm.deal SET closed_at = $3::timestamptz WHERE org_id = $1 AND id = $2`, [o.orgId, dLost.id, historicalLostAt]);

    const dLostCrossKeep = await exec<Deal>(o, 'crm.deal.move', { dealId: dLost.id, stageId: p2Lost.id, version: dLostClosed.version });
    expect(dLostCrossKeep.pipelineId).toBe(p2.id);
    expect(dLostCrossKeep.stageId).toBe(p2Lost.id);
    expect(dLostCrossKeep.closedAt).toBe(historicalLostAt);
    expect(dLostCrossKeep.lostReason).toBe('Giá cao');

    // lost -> lost cross-pipeline with a new lostReason replaces lostReason while preserving closed_at.
    const dLostCrossReplace = await exec<Deal>(o, 'crm.deal.move', { dealId: dLost.id, stageId: p1Lost.id, version: dLostCrossKeep.version, lostReason: 'Chọn đối thủ' });
    expect(dLostCrossReplace.closedAt).toBe(historicalLostAt);
    expect(dLostCrossReplace.lostReason).toBe('Chọn đối thủ');

    // lost -> won cross-pipeline stamps a fresh closed_at and clears lostReason.
    const dLostToWon = await exec<Deal>(o, 'crm.deal.move', { dealId: dLost.id, stageId: p2Won.id, version: dLostCrossReplace.version });
    expect(dLostToWon.stageKind).toBe('won');
    expect(dLostToWon.closedAt).not.toBe(historicalLostAt);
    expect(dLostToWon.lostReason).toBeNull();

    // closed -> open clears closed_at and lostReason.
    const dReopened = await exec<Deal>(o, 'crm.deal.move', { dealId: dLost.id, stageId: p1Open.id, version: dLostToWon.version });
    expect(dReopened.closedAt).toBeNull();
    expect(dReopened.lostReason).toBeNull();

    // --- Bulk crm.deal.bulk_update (move_stage) with mixed batches ---
    const bWon = await exec<Deal>(o, 'crm.deal.create', { partyId, title: 'Bulk Won', amount: '4000000', expectedClose: null, pipelineId: p1Id });
    await exec<Deal>(o, 'crm.deal.move', { dealId: bWon.id, stageId: p1Won.id, version: bWon.version });
    const bulkWonAt = '2026-09-01T10:00:00.000Z';
    await adminPool.query(`UPDATE ludy_crm.deal SET closed_at = $3::timestamptz WHERE org_id = $1 AND id = $2`, [o.orgId, bWon.id, bulkWonAt]);

    const bLost = await exec<Deal>(o, 'crm.deal.create', { partyId, title: 'Bulk Lost To Won', amount: '2000000', expectedClose: null, pipelineId: p1Id });
    await exec<Deal>(o, 'crm.deal.move', { dealId: bLost.id, stageId: p1Lost.id, version: bLost.version, lostReason: 'Ngân sách' });
    const bulkLostAt = '2026-09-02T10:00:00.000Z';
    await adminPool.query(`UPDATE ludy_crm.deal SET closed_at = $3::timestamptz WHERE org_id = $1 AND id = $2`, [o.orgId, bLost.id, bulkLostAt]);

    const bOpen = await exec<Deal>(o, 'crm.deal.create', { partyId, title: 'Bulk Open To Won', amount: '1000000', expectedClose: null, pipelineId: p1Id });

    const bulkToWonRes = await exec<DealBulkUpdateResult>(o, 'crm.deal.bulk_update', {
      action: 'move_stage',
      dealIds: [bWon.id, bLost.id, bOpen.id],
      stageId: p2Won.id,
    });
    expect(bulkToWonRes.updatedIds).toEqual([bWon.id, bLost.id, bOpen.id].sort());

    const bWonAfter = await query<Deal>(o, 'crm.deal.get', { dealId: bWon.id });
    const bLostAfter = await query<Deal>(o, 'crm.deal.get', { dealId: bLost.id });
    const bOpenAfter = await query<Deal>(o, 'crm.deal.get', { dealId: bOpen.id });
    expect(bWonAfter.closedAt).toBe(bulkWonAt);
    expect(bWonAfter.lostReason).toBeNull();
    expect(bLostAfter.closedAt).not.toBeNull();
    expect(bLostAfter.closedAt).not.toBe(bulkLostAt);
    expect(bLostAfter.lostReason).toBeNull();
    expect(bOpenAfter.closedAt).not.toBeNull();
    expect(bOpenAfter.lostReason).toBeNull();

    // Mixed batch moving to p2Lost without lostReason: existing lost keeps closed_at + lost_reason, while won/open stamp new closed_at and null lost_reason.
    const lLost = await exec<Deal>(o, 'crm.deal.create', { partyId, title: 'Bulk Lost Keep', amount: '6000000', expectedClose: null, pipelineId: p1Id });
    await exec<Deal>(o, 'crm.deal.move', { dealId: lLost.id, stageId: p1Lost.id, version: lLost.version, lostReason: 'Chưa đúng thời điểm' });
    const lLostAt = '2026-08-15T10:00:00.000Z';
    await adminPool.query(`UPDATE ludy_crm.deal SET closed_at = $3::timestamptz WHERE org_id = $1 AND id = $2`, [o.orgId, lLost.id, lLostAt]);

    const lWon = await exec<Deal>(o, 'crm.deal.create', { partyId, title: 'Bulk Won To Lost', amount: '7000000', expectedClose: null, pipelineId: p1Id });
    await exec<Deal>(o, 'crm.deal.move', { dealId: lWon.id, stageId: p1Won.id, version: lWon.version });
    const lWonAt = '2026-08-16T10:00:00.000Z';
    await adminPool.query(`UPDATE ludy_crm.deal SET closed_at = $3::timestamptz WHERE org_id = $1 AND id = $2`, [o.orgId, lWon.id, lWonAt]);

    const lOpen = await exec<Deal>(o, 'crm.deal.create', { partyId, title: 'Bulk Open To Lost', amount: '8000000', expectedClose: null, pipelineId: p1Id });

    await exec<DealBulkUpdateResult>(o, 'crm.deal.bulk_update', {
      action: 'move_stage',
      dealIds: [lLost.id, lWon.id, lOpen.id],
      stageId: p2Lost.id,
    });
    const lLostAfter = await query<Deal>(o, 'crm.deal.get', { dealId: lLost.id });
    const lWonAfter = await query<Deal>(o, 'crm.deal.get', { dealId: lWon.id });
    const lOpenAfter = await query<Deal>(o, 'crm.deal.get', { dealId: lOpen.id });
    expect(lLostAfter.closedAt).toBe(lLostAt);
    expect(lLostAfter.lostReason).toBe('Chưa đúng thời điểm');
    expect(lWonAfter.closedAt).not.toBeNull();
    expect(lWonAfter.closedAt).not.toBe(lWonAt);
    expect(lWonAfter.lostReason).toBeNull();
    expect(lOpenAfter.closedAt).not.toBeNull();
    expect(lOpenAfter.lostReason).toBeNull();

    // Bulk lost -> lost with explicit lostReason replaces lostReason while preserving closed_at.
    await exec<DealBulkUpdateResult>(o, 'crm.deal.bulk_update', {
      action: 'move_stage',
      dealIds: [lLost.id],
      stageId: p1Lost.id,
      lostReason: 'Cập nhật lý do',
    });
    const lLostReplaced = await query<Deal>(o, 'crm.deal.get', { dealId: lLost.id });
    expect(lLostReplaced.closedAt).toBe(lLostAt);
    expect(lLostReplaced.lostReason).toBe('Cập nhật lý do');

    // Bulk closed -> open clears closed_at and lostReason.
    await exec<DealBulkUpdateResult>(o, 'crm.deal.bulk_update', {
      action: 'move_stage',
      dealIds: [lLost.id],
      stageId: p2Open.id,
    });
    const lReopened = await query<Deal>(o, 'crm.deal.get', { dealId: lLost.id });
    expect(lReopened.closedAt).toBeNull();
    expect(lReopened.lostReason).toBeNull();
  });
});
