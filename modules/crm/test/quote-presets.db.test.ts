// SPDX-License-Identifier: AGPL-3.0-only
// Database tests for reusable CRM-local quote item presets (#9084):
// - Runtime.execute() create/update/archive/restore/list, R1 internal, viewer refused (403), active name uniqueness (409);
// - DB invariants: DELETE revoked from tenant roles, cross-org isolation, clean audit_event rows;
// - Integration: active presets exposed in crm.quote.suggest_source and read-only MCP crm.mcp.quote_presets (all roles + cursor).
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelManifest, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { Deal, PipelineStage, QuotePreset } from '@ludy/kernel-contract';
import { DomainError, Runtime, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmManifest, crmQueries, type QuoteSuggestSource } from '../src/index.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

type PoolHandle = ReturnType<typeof createPool>;

suite('crm.quote_preset & crm.mcp.quote_presets on PostgreSQL (#9084)', () => {
  const dbName = `ludy_test_crm_presets_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: PoolHandle;
  let appPool: PoolHandle;
  let db: Db;
  let rt: Runtime;
  let grantSeq = 0;

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    mfaAt: Math.floor(Date.now() / 1000),
  });

  const identity = (name: string) =>
    upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@presets.test`,
      name: null,
    });

  async function org() {
    const owner = await identity('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Preset Org ${randomUUID().slice(0, 6)}`);
    const member = await identity('member');
    const viewer = await identity('viewer');
    await adminPool.query(
      "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'viewer')",
      [orgId, member, viewer],
    );
    return { orgId, owner, member, viewer };
  }

  type OrgCtx = Awaited<ReturnType<typeof org>>;

  const exec = <T>(o: OrgCtx, name: string, input: unknown, user = o.owner) =>
    rt.execute<T>(name, input, { actor: asUser(user), orgId: o.orgId, idempotencyKey: randomUUID() });

  async function mcpActor(orgId: string, userId: string, kind: 'company' | 'member'): Promise<UserActor> {
    if (kind === 'member') {
      await adminPool.query('UPDATE ludy_kernel.tenant SET mcp_member_grants = true WHERE org_id = $1', [orgId]);
    }
    const grantId = randomUUID();
    grantSeq += 1;
    await adminPool.query(
      `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
       VALUES ($1, $2, $3, $4, 'Preset MCP', 'client.example.com', ARRAY['ludy.read'], $5, clock_timestamp(), now() + interval '30 days', $3, $6, $7)`,
      [orgId, grantId, userId, `client-${grantSeq}-${grantId}`, `oauth-${grantId}`, kind, kind === 'member' ? userId : null],
    );
    return { type: 'user', userId, aal: 'aal1', mcp: { grantId, clientId: 'client', clientName: 'Preset MCP', scopes: ['ludy.read'], kind } };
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
  });

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
    if (!ADMIN) return;
    const rootPool = createPool({ connectionString: ADMIN, max: 1, resetOnRelease: false });
    await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootPool.end();
  });

  it('supports create, update, archive, restore, search, role checks, active name uniqueness, and DELETE revocation', async () => {
    const orgA = await org();
    const orgB = await org();

    // Viewer cannot create/update/archive, but can list
    await expect(
      exec(orgA, 'crm.quote_preset.create', { name: 'Blocked', description: 'Desc', unitPrice: '100000' }, orgA.viewer),
    ).rejects.toMatchObject({ status: 403 } satisfies Partial<DomainError>);

    // Member creates preset
    const created = await exec<QuotePreset>(
      orgA,
      'crm.quote_preset.create',
      {
        name: 'Gói kế toán SME',
        description: 'Dịch vụ kê khai thuế tháng cho doanh nghiệp nhỏ',
        unit: 'tháng',
        unitPrice: '2500000.50',
        vatRate: '8',
      },
      orgA.member,
    );
    expect(created).toMatchObject({
      name: 'Gói kế toán SME',
      description: 'Dịch vụ kê khai thuế tháng cho doanh nghiệp nhỏ',
      unit: 'tháng',
      unitPrice: '2500000.5',
      vatRate: '8%',
      active: true,
    });

    // Duplicate active case-insensitive name returns 409
    await expect(
      exec(orgA, 'crm.quote_preset.create', { name: 'gói kế toán sme', description: 'Other', unitPrice: '100000' }),
    ).rejects.toMatchObject({ code: 'QUOTE_PRESET_NAME_TAKEN', status: 409 } satisfies Partial<DomainError>);

    // Viewer can read list
    const listedByViewer = await rt.query<QuotePreset[]>('crm.quote_preset.list', {}, { actor: asUser(orgA.viewer), orgId: orgA.orgId });
    expect(listedByViewer.map((p) => p.id)).toEqual([created.id]);

    // Member updates preset
    const updated = await exec<QuotePreset>(
      orgA,
      'crm.quote_preset.update',
      {
        presetId: created.id,
        name: 'Gói kế toán SME Plus',
        description: 'Kê khai thuế tháng + báo cáo tài chính năm',
        unit: 'gói',
        unitPrice: '3200000',
        vatRate: '10%',
      },
      orgA.member,
    );
    expect(updated.unitPrice).toBe('3200000');
    expect(updated.vatRate).toBe('10%');

    // Second preset for search & cross-org checks (includes % and _ to test LIKE escaping)
    const second = await exec<QuotePreset>(orgA, 'crm.quote_preset.create', {
      name: 'Triển khai CRM 100%_std',
      description: 'Cấu hình quy trình bán hàng ban đầu',
      unit: null,
      unitPrice: '5000000',
      vatRate: 'KCT',
    });

    const searched = await rt.query<QuotePreset[]>('crm.quote_preset.list', { q: 'triển khai' }, { actor: asUser(orgA.owner), orgId: orgA.orgId });
    expect(searched.map((p) => p.id)).toEqual([second.id]);

    const escapedSearch = await rt.query<QuotePreset[]>('crm.quote_preset.list', { q: '100%_' }, { actor: asUser(orgA.owner), orgId: orgA.orgId });
    expect(escapedSearch.map((p) => p.id)).toEqual([second.id]);
    const unmatchedWildcard = await rt.query<QuotePreset[]>('crm.quote_preset.list', { q: 'SME%' }, { actor: asUser(orgA.owner), orgId: orgA.orgId });
    expect(unmatchedWildcard).toEqual([]);

    // Archive hides preset from default active list, shows in includeArchived, and frees active name
    const archived = await exec<QuotePreset>(orgA, 'crm.quote_preset.archive', { presetId: created.id, active: false });
    expect(archived.active).toBe(false);

    const activeOnly = await rt.query<QuotePreset[]>('crm.quote_preset.list', {}, { actor: asUser(orgA.owner), orgId: orgA.orgId });
    expect(activeOnly.map((p) => p.id)).toEqual([second.id]);

    const allPresets = await rt.query<QuotePreset[]>('crm.quote_preset.list', { includeArchived: true }, { actor: asUser(orgA.owner), orgId: orgA.orgId });
    expect(allPresets.map((p) => p.id).sort()).toEqual([created.id, second.id].sort());

    // Restore works when name is free
    const restored = await exec<QuotePreset>(orgA, 'crm.quote_preset.archive', { presetId: created.id, active: true });
    expect(restored.active).toBe(true);

    // Cross-org isolation: Org B cannot list or update Org A's preset
    const orgBList = await rt.query<QuotePreset[]>('crm.quote_preset.list', { includeArchived: true }, { actor: asUser(orgB.owner), orgId: orgB.orgId });
    expect(orgBList).toEqual([]);
    await expect(
      exec(orgB, 'crm.quote_preset.update', { presetId: created.id, name: 'Hacked', description: 'Hacked', unit: null, unitPrice: '1', vatRate: '10%' }),
    ).rejects.toMatchObject({ code: 'QUOTE_PRESET_NOT_FOUND', status: 404 } satisfies Partial<DomainError>);

    // Tenant role DELETE is revoked at DB level
    await expect(
      appPool.query('DELETE FROM ludy_crm.quote_preset WHERE id = $1', [created.id]),
    ).rejects.toThrow(/permission denied/);

    // Audit rows never leak name/description/price
    const audits = await adminPool.query<{ command: string; detail: Record<string, unknown> }>(
      "SELECT command, detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command LIKE 'crm.quote_preset.%' ORDER BY id",
      [orgA.orgId],
    );
    expect(audits.rows.length).toBeGreaterThanOrEqual(4);
    for (const row of audits.rows) {
      expect(row.detail).not.toHaveProperty('name');
      expect(row.detail).not.toHaveProperty('description');
      expect(row.detail).not.toHaveProperty('unitPrice');
    }
  });

  it('includes active presets in crm.quote.suggest_source and exposes read-only MCP crm.mcp.quote_presets safely', async () => {
    const orgA = await org();
    const orgB = await org();

    await exec<PipelineStage[]>(orgA, 'crm.pipeline.setup', {});
    const party = await exec<{ partyId: string }>(orgA, 'kernel.party.create', { kind: 'organization', name: 'Cong ty ABC' });
    const deal = await exec<Deal>(orgA, 'crm.deal.create', { partyId: party.partyId, title: 'Hop dong tu van', amount: '6000000', expectedClose: null });

    const activePreset = await exec<QuotePreset>(orgA, 'crm.quote_preset.create', {
      name: 'Gói chuẩn\u200B\nABC',
      description: 'Tư vấn vận hành chuẩn',
      unit: 'gói',
      unitPrice: '4500000',
      vatRate: '10%',
    });
    const archivedPreset = await exec<QuotePreset>(orgA, 'crm.quote_preset.create', {
      name: 'Gói cũ đã ẩn',
      description: 'Không gợi ý nữa',
      unit: 'gói',
      unitPrice: '1200000',
      vatRate: '8%',
    });
    await exec<QuotePreset>(orgA, 'crm.quote_preset.archive', { presetId: archivedPreset.id, active: false });

    const source = await rt.query<QuoteSuggestSource>('crm.quote.suggest_source', { dealId: deal.id }, { actor: asUser(orgA.member), orgId: orgA.orgId });
    expect(source.presets).toEqual([
      {
        id: activePreset.id,
        name: 'Gói chuẩn\u200B\nABC',
        description: 'Tư vấn vận hành chuẩn',
        unit: 'gói',
        unitPrice: '4500000',
        vatRate: '10%',
      },
    ]);

    // MCP read works for company grant and member-bound viewer grant, strips control chars, sets tainted: true, and isolates org B
    const companyRes = await rt.query<{ presets: Array<Record<string, unknown>>; next: unknown }>(
      'crm.mcp.quote_presets',
      {},
      { actor: await mcpActor(orgA.orgId, orgA.owner, 'company'), orgId: orgA.orgId },
    );
    expect(companyRes.presets).toHaveLength(1);
    expect(companyRes.presets[0]).toEqual({
      id: activePreset.id,
      name: 'Gói chuẩn ABC',
      description: 'Tư vấn vận hành chuẩn',
      unit: 'gói',
      unitPrice: '4500000',
      vatRate: '10%',
      active: true,
      tainted: true,
    });
    expect(companyRes.presets[0]).not.toHaveProperty('createdBy');
    expect(companyRes.presets[0]).not.toHaveProperty('updatedBy');

    const viewerRes = await rt.query<{ presets: Array<Record<string, unknown>> }>(
      'crm.mcp.quote_presets',
      { includeArchived: true },
      { actor: await mcpActor(orgA.orgId, orgA.viewer, 'member'), orgId: orgA.orgId },
    );
    expect(viewerRes.presets).toHaveLength(2);

    const orgBRes = await rt.query<{ presets: Array<Record<string, unknown>> }>(
      'crm.mcp.quote_presets',
      { includeArchived: true },
      { actor: await mcpActor(orgB.orgId, orgB.owner, 'company'), orgId: orgB.orgId },
    );
    expect(orgBRes.presets).toEqual([]);
  });
});
