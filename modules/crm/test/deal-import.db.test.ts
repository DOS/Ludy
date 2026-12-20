// SPDX-License-Identifier: AGPL-3.0-only
// Database tests for crm.deal.import_csv (#10560): happy path, stage matching & fallback, Won/Lost closed_at,
// decimal amounts, auto-match/create Company & Contact + company_id linking, createMissingParties: false,
// duplicate skipping (DB + intra-batch), partial invalid rows, strict actor/RBAC 403 guards, cross-org isolation,
// and zero-PII audit logging.
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelManifest, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { Deal, DealImportCsvResult, PipelineStage } from '@ludy/kernel-contract';
import { DomainError, Runtime, type Actor } from '@ludy/kernel-runtime';
import { crmCommands, crmManifest, crmQueries } from '../src/index.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

type PoolHandle = ReturnType<typeof createPool>;

suite('crm.deal.import_csv on PostgreSQL (#10560)', () => {
  const dbName = `ludy_test_crm_deal_import_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: PoolHandle;
  let appPool: PoolHandle;
  let workerPool: PoolHandle;
  let db: Db;
  let rt: Runtime;
  let workerRt: Runtime;

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    mfaAt: Math.floor(Date.now() / 1000),
  });

  const identity = (prefix: string, displayName: string | null = null) =>
    upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${prefix}-${randomUUID().slice(0, 8)}@deal-import.example`,
      name: displayName,
    });

  async function createTestOrg() {
    const owner = await identity('owner', 'Nguyễn Chủ Doanh Nghiệp');
    const { orgId } = await createOrg(rt, asUser(owner), `Deal Import Org ${randomUUID().slice(0, 6)}`);
    const member = await identity('member', 'Trần Nhân Viên');
    const viewer = await identity('viewer', 'Lê Người Xem');
    await adminPool.query(
      "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'viewer')",
      [orgId, member, viewer],
    );
    return { orgId, owner, member, viewer };
  }

  type OrgCtx = Awaited<ReturnType<typeof createTestOrg>>;

  const exec = <T>(o: OrgCtx, name: string, input: unknown, actor: Actor = asUser(o.owner)) =>
    rt.execute<T>(name, input, { actor, orgId: o.orgId, idempotencyKey: randomUUID() });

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
    const worker = new URL(adminUrl);
    worker.username = 'ludy_worker';
    worker.password = 'test-worker-pw';
    workerPool = createPool({ connectionString: worker.toString(), max: 2 });
    const workerDb = createDb(workerPool);
    workerRt = new Runtime(workerDb, { manifests: [kernelManifest.tables, crmManifest.tables] }).register({
      commands: [...kernelCommands, ...crmCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries],
    });
  });

  afterAll(async () => {
    await workerPool?.end();
    await appPool?.end();
    await adminPool?.end();
    if (!ADMIN) return;
    const rootPool = createPool({ connectionString: ADMIN, max: 1, resetOnRelease: false });
    await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootPool.end();
  });

  it('imports deals with stage matching, fallback, Won/Lost closed_at, decimal amounts, auto-created & linked parties, and zero-PII audit', async () => {
    const o = await createTestOrg();
    const existingCo = await exec<{ partyId: string }>(o, 'kernel.party.create', {
      kind: 'organization',
      name: 'Công ty Cổ phần Minh Khang',
    });
    const existingPerson = await exec<{ partyId: string }>(o, 'kernel.party.create', {
      kind: 'person',
      name: 'Đặng Bảo Ngọc',
      phone: '0999888777',
    });
    const sameNamePerson = await exec<{ partyId: string }>(o, 'kernel.party.create', {
      kind: 'person',
      name: 'Nguyễn Văn An',
      email: 'an.existing@minhkhang.example',
    });

    const result = await exec<DealImportCsvResult>(o, 'crm.deal.import_csv', {
      createMissingParties: true,
      skipDuplicates: true,
      rows: [
        {
          rowNo: 1,
          title: 'Gói phần mềm kho SECRET_TITLE_01',
          stageName: 'Báo giá',
          amount: '45000000.50',
          expectedClose: '2026-06-30',
          companyName: 'Công ty Cổ phần Minh Khang',
          contactName: 'Phạm Hoàng Nam',
          contactEmail: 'nam.secret@minhkhang.example',
          contactPhone: '0901234567',
          ownerName: 'Trần Nhân Viên',
        },
        {
          rowNo: 2,
          title: 'Hợp đồng bảo trì năm',
          stageName: 'Won',
          amount: '120000000',
          expectedClose: '2026-07-15',
          companyName: 'Công ty TNHH Tân Phát Mới',
          contactName: 'Lê Thu Hà',
          contactEmail: 'ha@tanphat.example',
          contactPhone: '0912345678',
          ownerName: null,
        },
        {
          rowNo: 3,
          title: 'Đơn hàng thử nghiệm',
          stageName: 'Giai đoạn không tồn tại',
          amount: '',
          expectedClose: '',
          companyName: null,
          contactName: 'Võ Minh Quân',
          contactEmail: 'quan@solo.example',
          contactPhone: null,
          ownerName: null,
        },
        {
          rowNo: 4,
          title: 'Cơ hội đã hủy',
          stageName: 'Lost',
          amount: '8500000.25',
          expectedClose: null,
          companyName: 'Công ty TNHH Tân Phát Mới',
          contactName: null,
          contactEmail: null,
          contactPhone: null,
          ownerName: null,
        },
        {
          rowNo: 5,
          title: 'Gia hạn gói qua SĐT quốc tế',
          stageName: 'Mới',
          amount: '15000000',
          expectedClose: null,
          companyName: null,
          contactName: 'Ngọc Khách Quen',
          contactEmail: null,
          contactPhone: '+84 999 888 777',
          ownerName: null,
        },
        {
          rowNo: 6,
          title: 'Tư vấn khách cùng tên khác email',
          stageName: 'Mới',
          amount: '5000000',
          expectedClose: null,
          companyName: null,
          contactName: 'Nguyễn Văn An',
          contactEmail: 'an.new@other.example',
          contactPhone: null,
          ownerName: null,
        },
      ],
    });

    expect(result.totalRows).toBe(6);
    expect(result.createdDeals).toBe(6);
    expect(result.createdCompanies).toBe(1); // Tân Phát Mới reused between row 2 & row 4
    expect(result.createdContacts).toBe(4); // Nam, Ha, Quan, and distinct Nguyễn Văn An (row 6); row 5 matched existingPerson by phoneKey
    expect(result.linkedContacts).toBe(2);
    expect(result.skippedRows).toBe(0);
    expect(result.duplicateRows).toBe(0);
    expect(result.errorRows).toBe(0);

    expect(result.rows[0]!.status).toBe('created');
    expect(result.rows[0]!.partyId).toBe(existingCo.partyId);
    expect(result.rows[0]!.stageFallback).toBe(false);
    expect(result.rows[2]!.stageFallback).toBe(true);
    expect(result.rows[4]!.status).toBe('created');
    expect(result.rows[4]!.partyId).toBe(existingPerson.partyId);
    expect(result.rows[5]!.status).toBe('created');
    expect(result.rows[5]!.partyId).not.toBe(sameNamePerson.partyId);

    const stages = await rt.query<PipelineStage[]>('crm.stage.list', {}, { actor: asUser(o.owner), orgId: o.orgId });
    const stageById = new Map(stages.map((s) => [s.id, s]));

    // Verify deal rows in DB: amounts, closed_at, owner_user_id, actor_origin, tainted, sort_key.
    const dealRows = await adminPool.query<{
      id: string;
      party_id: string;
      title: string;
      amount: string;
      stage_id: string;
      expected_close: string | null;
      owner_user_id: string | null;
      closed_at: Date | null;
      actor_origin: string;
      tainted: boolean;
    }>(
      `SELECT id, party_id, title, amount::text, stage_id, expected_close::text, owner_user_id, closed_at, actor_origin, tainted
         FROM ludy_crm.deal
        WHERE org_id = $1`,
      [o.orgId],
    );
    expect(dealRows.rows).toHaveLength(6);
    const byId = new Map(dealRows.rows.map((r) => [r.id, r]));

    const d1 = byId.get(result.rows[0]!.dealId!)!;
    expect(d1.party_id).toBe(existingCo.partyId);
    expect(d1.amount).toBe('45000000.50');
    expect(d1.expected_close).toBe('2026-06-30');
    expect(d1.owner_user_id).toBe(o.member);
    expect(d1.closed_at).toBeNull();
    expect(d1.actor_origin).toBe('ui');
    expect(d1.tainted).toBe(false);
    expect(stageById.get(d1.stage_id)?.name).toBe('Báo giá');

    const d2 = byId.get(result.rows[1]!.dealId!)!;
    expect(stageById.get(d2.stage_id)?.kind).toBe('won');
    expect(d2.closed_at).not.toBeNull();

    const d3 = byId.get(result.rows[2]!.dealId!)!;
    expect(stageById.get(d3.stage_id)?.kind).toBe('open');
    expect(d3.amount).toBe('0.00');
    expect(d3.closed_at).toBeNull();

    const d4 = byId.get(result.rows[3]!.dealId!)!;
    expect(stageById.get(d4.stage_id)?.kind).toBe('lost');
    expect(d4.closed_at).not.toBeNull();
    expect(d4.party_id).toBe(d2.party_id);

    // Verify stage history rows created for all 6 deals.
    const hist = await adminPool.query<{ deal_id: string }>(
      'SELECT deal_id FROM ludy_crm.deal_stage_history WHERE org_id = $1',
      [o.orgId],
    );
    expect(hist.rows).toHaveLength(6);

    // Verify new contacts were linked to their companies with source_trust = 'external'.
    const contacts = await adminPool.query<{ name: string; company_id: string | null; source_trust: string }>(
      "SELECT name, company_id, source_trust FROM ludy_kernel.party WHERE org_id = $1 AND kind = 'person'",
      [o.orgId],
    );
    const nam = contacts.rows.find((c) => c.name === 'Phạm Hoàng Nam');
    const ha = contacts.rows.find((c) => c.name === 'Lê Thu Hà');
    const quan = contacts.rows.find((c) => c.name === 'Võ Minh Quân');
    expect(nam?.company_id).toBe(existingCo.partyId);
    expect(nam?.source_trust).toBe('external');
    expect(ha?.company_id).toBe(d2.party_id);
    expect(quan?.company_id).toBeNull();

    // Verify zero-PII audit payload for crm.deal.import_csv.
    const audit = await adminPool.query<{ detail: Record<string, unknown> }>(
      "SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'crm.deal.import_csv' ORDER BY occurred_at DESC, id DESC LIMIT 1",
      [o.orgId],
    );
    expect(audit.rows).toHaveLength(1);
    const detail = audit.rows[0]!.detail;
    expect(detail).toMatchObject({
      totalRows: 6,
      createdDeals: 6,
      createdCompanies: 1,
      createdContacts: 4,
      linkedContacts: 2,
      skippedRows: 0,
      duplicateRows: 0,
      errorRows: 0,
    });
    const serialized = JSON.stringify(detail);
    expect(serialized).not.toContain('SECRET_TITLE_01');
    expect(serialized).not.toContain('nam.secret@minhkhang.example');
    expect(serialized).not.toContain('0901234567');
    expect(serialized).not.toContain('Minh Khang');
  });

  it('respects createMissingParties: false, skips DB + intra-batch duplicates without orphan parties, and handles partial invalid & ambiguous rows', async () => {
    const o = await createTestOrg();
    const co1 = await exec<{ partyId: string }>(o, 'kernel.party.create', {
      kind: 'organization',
      name: 'Công ty Ánh Dương',
    });
    await exec<Deal>(o, 'crm.deal.create', {
      partyId: co1.partyId,
      title: 'Gói Đã Có',
      amount: '5000000',
      expectedClose: null,
    });

    // Two companies with identical folded name trigger AMBIGUOUS_PARTY.
    await exec<{ partyId: string }>(o, 'kernel.party.create', { kind: 'organization', name: 'Công ty Trùng Tên' });
    await exec<{ partyId: string }>(o, 'kernel.party.create', { kind: 'organization', name: 'Cong ty Trung Ten' });

    const r1 = await exec<DealImportCsvResult>(
      o,
      'crm.deal.import_csv',
      {
        createMissingParties: false,
        skipDuplicates: true,
        rows: [
          // 1. Valid match to existing company
          { rowNo: 1, title: 'Deal Hợp Lệ', amount: '1000000', companyName: 'Cong ty Anh Duong' },
          // 2. Existing DB duplicate (folded title match) + would-be new contact must NOT be created
          { rowNo: 2, title: 'goi da co', amount: '5000000', companyName: 'Công ty Ánh Dương', contactName: 'Orphan Contact' },
          // 3. Intra-batch duplicate of row 1
          { rowNo: 3, title: 'DEAL HOP LE', amount: '1000000', companyName: 'Công ty Ánh Dương' },
          // 4. Missing party with createMissingParties: false -> PARTY_NOT_FOUND
          { rowNo: 4, title: 'Deal Khách Mới', amount: '2000000', companyName: 'Công ty Chưa Có' },
          // 5. Ambiguous company -> AMBIGUOUS_PARTY
          { rowNo: 5, title: 'Deal Trùng Công Ty', amount: '2000000', companyName: 'Công ty Trùng Tên' },
          // 6. Invalid title
          { rowNo: 6, title: '   ', amount: '1000000', companyName: 'Công ty Ánh Dương' },
          // 7. Invalid amount
          { rowNo: 7, title: 'Deal Sai Tiền', amount: '-500', companyName: 'Công ty Ánh Dương' },
          // 8. Invalid close date
          { rowNo: 8, title: 'Deal Sai Ngày', amount: '1000', expectedClose: '2026-02-30', companyName: 'Công ty Ánh Dương' },
          // 9. Missing customer
          { rowNo: 9, title: 'Deal Thiếu Khách', amount: '1000' },
          // 10. Invalid contact email
          { rowNo: 10, title: 'Deal Sai Email', amount: '1000', contactName: 'Anh A', contactEmail: 'not-an-email' },
        ],
      },
      asUser(o.member),
    );

    expect(r1.totalRows).toBe(10);
    expect(r1.createdDeals).toBe(1);
    expect(r1.createdCompanies).toBe(0);
    expect(r1.createdContacts).toBe(0);
    expect(r1.duplicateRows).toBe(2);
    expect(r1.errorRows).toBe(7);
    expect(r1.skippedRows).toBe(9);

    expect(r1.rows.map((r) => [r.rowNo, r.status, r.errorCode])).toEqual([
      [1, 'created', null],
      [2, 'skipped_duplicate', 'DUPLICATE_DEAL'],
      [3, 'skipped_duplicate', 'DUPLICATE_DEAL'],
      [4, 'error', 'PARTY_NOT_FOUND'],
      [5, 'error', 'AMBIGUOUS_PARTY'],
      [6, 'error', 'INVALID_TITLE'],
      [7, 'error', 'INVALID_AMOUNT'],
      [8, 'error', 'INVALID_CLOSE_DATE'],
      [9, 'error', 'MISSING_CUSTOMER'],
      [10, 'error', 'INVALID_CONTACT'],
    ]);

    // Verify no orphan contact or missing company was created.
    const orphan = await adminPool.query(
      "SELECT id FROM ludy_kernel.party WHERE org_id = $1 AND name IN ('Orphan Contact', 'Công ty Chưa Có')",
      [o.orgId],
    );
    expect(orphan.rows).toHaveLength(0);
  });

  it('refuses viewer, MCP, extension, agent, and system actors with 403 and isolates orgs', async () => {
    const orgA = await createTestOrg();
    const orgB = await createTestOrg();

    await exec<{ partyId: string }>(orgB, 'kernel.party.create', {
      kind: 'organization',
      name: 'Công ty Riêng Của Org B',
    });

    const payload = {
      createMissingParties: false,
      skipDuplicates: true,
      rows: [{ rowNo: 1, title: 'Cross Org Probe', amount: '1000', companyName: 'Công ty Riêng Của Org B' }],
    };

    // Org A cannot match Org B's party.
    const crossOrg = await exec<DealImportCsvResult>(orgA, 'crm.deal.import_csv', payload);
    expect(crossOrg.createdDeals).toBe(0);
    expect(crossOrg.rows[0]!.errorCode).toBe('PARTY_NOT_FOUND');

    // Viewer refused with 403.
    await expect(
      exec(orgA, 'crm.deal.import_csv', payload, asUser(orgA.viewer)),
    ).rejects.toMatchObject({ status: 403 } satisfies Partial<DomainError>);

    // MCP user actor with live agent_grant refused with 403 (passes checkSession, blocked by actor guard).
    const grantId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
       VALUES ($1, $2, $3, $4, 'Test Client', 'client.example.com', ARRAY['ludy.read'], $5, clock_timestamp(), now() + interval '30 days', $3, 'company', NULL)`,
      [orgA.orgId, grantId, orgA.owner, `client-${grantId}`, `oauth-${grantId}`],
    );
    await expect(
      exec(orgA, 'crm.deal.import_csv', payload, {
        ...asUser(orgA.owner),
        mcp: { grantId, clientId: `client-${grantId}`, clientName: 'Test Client', scopes: ['ludy.read'], kind: 'company' },
      }),
    ).rejects.toMatchObject({ status: 403 } satisfies Partial<DomainError>);

    // Extension user actor with live extension_token refused with 403 (passes checkSession, blocked by actor guard).
    const tokenId = randomUUID();
    const tokenHash = createHash('sha256').update(`crx_${randomUUID()}`).digest();
    await adminPool.query(
      `INSERT INTO ludy_kernel.extension_token (org_id, id, user_id, token_hash, device_name, scopes, created_at, expires_at, created_by)
       VALUES ($1, $2, $3, $4, 'Clipper', ARRAY['notes'], now(), now() + interval '7 days', $3)`,
      [orgA.orgId, tokenId, orgA.owner, tokenHash],
    );
    await expect(
      exec(orgA, 'crm.deal.import_csv', payload, {
        ...asUser(orgA.owner),
        extension: { tokenId, scopes: ['notes'] },
      }),
    ).rejects.toMatchObject({ status: 403 } satisfies Partial<DomainError>);

    // System actor refused with 403.
    await expect(
      workerRt.execute('crm.deal.import_csv', payload, {
        actor: { type: 'system', component: 'test.system' },
        orgId: orgA.orgId,
      }),
    ).rejects.toMatchObject({ status: 403 } satisfies Partial<DomainError>);

    // Agent actor refused with 403.
    await expect(
      workerRt.execute('crm.deal.import_csv', payload, {
        actor: { type: 'agent', agentId: randomUUID(), runId: randomUUID() },
        orgId: orgA.orgId,
      }),
    ).rejects.toMatchObject({ status: 403 } satisfies Partial<DomainError>);
  });

  it('flags intra-batch contact key conflicts and cross-source matches as AMBIGUOUS_PARTY without creating orphan deals (#10606)', async () => {
    const o = await createTestOrg();
    await exec<{ partyId: string }>(o, 'kernel.party.create', {
      kind: 'person',
      name: 'Phạm Sẵn Có',
      phone: '0900000001',
    });

    const result = await exec<DealImportCsvResult>(o, 'crm.deal.import_csv', {
      createMissingParties: true,
      skipDuplicates: true,
      rows: [
        // 1. Creates planned contact A (email alpha, name Nguyễn Trung A).
        {
          rowNo: 1,
          title: 'Deal 1 Planned Alpha',
          amount: '1000000',
          contactName: 'Nguyễn Trung A',
          contactEmail: 'alpha@conflict.example',
        },
        // 2. Creates planned contact B (email beta, phone 0900000002, same name Nguyễn Trung A).
        {
          rowNo: 2,
          title: 'Deal 2 Planned Beta',
          amount: '2000000',
          contactName: 'Nguyễn Trung A',
          contactEmail: 'beta@conflict.example',
          contactPhone: '0900000002',
        },
        // 3. Email matches planned A while phone matches planned B -> AMBIGUOUS_PARTY.
        {
          rowNo: 3,
          title: 'Deal 3 Intra-Batch Email/Phone Conflict',
          amount: '3000000',
          contactName: 'Xung Đột',
          contactEmail: 'alpha@conflict.example',
          contactPhone: '+84 900 000 002',
        },
        // 4. Name-only row matching two planned contacts with identical folded name -> AMBIGUOUS_PARTY.
        {
          rowNo: 4,
          title: 'Deal 4 Intra-Batch Name Conflict',
          amount: '4000000',
          contactName: 'Nguyen Trung A',
        },
        // 5. Email matches planned A while phone matches existing DB contact -> AMBIGUOUS_PARTY.
        {
          rowNo: 5,
          title: 'Deal 5 Cross-Source Conflict',
          amount: '5000000',
          contactName: 'Xung Đột Chéo',
          contactEmail: 'alpha@conflict.example',
          contactPhone: '0900000001',
        },
      ],
    });

    expect(result.totalRows).toBe(5);
    expect(result.createdDeals).toBe(2);
    expect(result.createdContacts).toBe(2);
    expect(result.errorRows).toBe(3);
    expect(result.skippedRows).toBe(3);
    expect(result.rows.map((r) => [r.rowNo, r.status, r.errorCode])).toEqual([
      [1, 'created', null],
      [2, 'created', null],
      [3, 'error', 'AMBIGUOUS_PARTY'],
      [4, 'error', 'AMBIGUOUS_PARTY'],
      [5, 'error', 'AMBIGUOUS_PARTY'],
    ]);

    const deals = await adminPool.query<{ title: string }>(
      'SELECT title FROM ludy_crm.deal WHERE org_id = $1 ORDER BY title',
      [o.orgId],
    );
    expect(deals.rows.map((r) => r.title)).toEqual(['Deal 1 Planned Alpha', 'Deal 2 Planned Beta']);
  });

  it('detects existing deals on merged alias parties via canonical duplicate_of during duplicate skipping (#10606)', async () => {
    const o = await createTestOrg();
    const coCanonical = await exec<{ partyId: string }>(o, 'kernel.party.create', {
      kind: 'organization',
      name: 'Công ty Cổ phần Trường Thịnh',
    });
    const coAlias = await exec<{ partyId: string }>(o, 'kernel.party.create', {
      kind: 'organization',
      name: 'Trường Thịnh Cũ',
    });
    await exec<Deal>(o, 'crm.deal.create', {
      partyId: coAlias.partyId,
      title: 'Hợp đồng ERP 2026',
      amount: '50000000',
      expectedClose: null,
    });
    await adminPool.query(
      'UPDATE ludy_kernel.party SET duplicate_of = $3 WHERE org_id = $1 AND id = $2',
      [o.orgId, coAlias.partyId, coCanonical.partyId],
    );

    const personCanonical = await exec<{ partyId: string }>(o, 'kernel.party.create', {
      kind: 'person',
      name: 'Lê Minh Châu',
      email: 'chau@truongthinh.example',
    });
    const personAlias = await exec<{ partyId: string }>(o, 'kernel.party.create', {
      kind: 'person',
      name: 'Châu Hồ Sơ Cũ',
      phone: '0900000003',
    });
    await exec<Deal>(o, 'crm.deal.create', {
      partyId: personAlias.partyId,
      title: 'Tư vấn cá nhân',
      amount: '12000000',
      expectedClose: null,
    });
    await adminPool.query(
      'UPDATE ludy_kernel.party SET duplicate_of = $3 WHERE org_id = $1 AND id = $2',
      [o.orgId, personAlias.partyId, personCanonical.partyId],
    );

    const result = await exec<DealImportCsvResult>(o, 'crm.deal.import_csv', {
      createMissingParties: false,
      skipDuplicates: true,
      rows: [
        // 1. Canonical company + folded title of deal stored under merged alias -> DUPLICATE_DEAL.
        { rowNo: 1, title: 'hop dong erp 2026', amount: '50000000', companyName: 'Công ty Cổ phần Trường Thịnh' },
        // 2. Alias company name + same title -> resolves to canonical and skips as DUPLICATE_DEAL.
        { rowNo: 2, title: 'Hợp đồng ERP 2026', amount: '50000000', companyName: 'Trường Thịnh Cũ' },
        // 3. Canonical person email + folded title of deal stored under merged person alias -> DUPLICATE_DEAL.
        { rowNo: 3, title: 'tu van ca nhan', amount: '12000000', contactEmail: 'chau@truongthinh.example' },
        // 4. Non-duplicate deal on canonical company -> created normally.
        { rowNo: 4, title: 'Hợp đồng mở rộng mới', amount: '25000000', companyName: 'Công ty Cổ phần Trường Thịnh' },
      ],
    });

    expect(result.totalRows).toBe(4);
    expect(result.createdDeals).toBe(1);
    expect(result.duplicateRows).toBe(3);
    expect(result.errorRows).toBe(0);
    expect(result.rows.map((r) => [r.rowNo, r.status, r.errorCode, r.partyId])).toEqual([
      [1, 'skipped_duplicate', 'DUPLICATE_DEAL', coCanonical.partyId],
      [2, 'skipped_duplicate', 'DUPLICATE_DEAL', coCanonical.partyId],
      [3, 'skipped_duplicate', 'DUPLICATE_DEAL', personCanonical.partyId],
      [4, 'created', null, coCanonical.partyId],
    ]);
  });
});
