// SPDX-License-Identifier: AGPL-3.0-only
// Unit + PostgreSQL 17 integration tests for Wave 53D (Slice 187, #12996):
//   - sign.counterparty.lookup_mst enforces org_app_on(org_id, 'sign'), writer roles, and org RLS
//   - PDPL 91/2025/QH15 Guard deterministically blocks 12-digit personal CCCD before any lookup
//   - Lookup precedence: crm.party (organization only, when CRM on) -> confirmed ludy_sign obligations (HR-scoped) -> tax_lookup_cache
//   - Tax-status shield classifies active/inactive/unknown (including negated phrases) and ignores household cache rows
//   - Graceful offline parity when deployment or org external tax lookup is disabled
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import {
  createOrg,
  kernelCommands,
  kernelManifest,
  kernelQueries,
  upsertIdentity,
} from '@ludy/kernel';
import type { SignCounterpartyMstLookupResult } from '@ludy/kernel-contract';
import { DomainError, Runtime, contentGeneration, fileKey, sha256Hex } from '@ludy/kernel-runtime';
import {
  classifyVietnamTaxStatus,
  normalizeSignCounterpartyMst,
  signCommands,
  signManifest,
  signQueries,
} from '../src/index.ts';

describe('Wave 53D MST normalization, PDPL guard, and tax-status shield (pure)', () => {
  it('accepts 10-digit enterprise and 13-digit branch MSTs', () => {
    expect(normalizeSignCounterpartyMst('0101234567')).toEqual({
      normalizedTaxCode: '0101234567',
      digits: '0101234567',
      codeKind: 'enterprise_10',
    });
    expect(normalizeSignCounterpartyMst('0101234567001')).toEqual({
      normalizedTaxCode: '0101234567-001',
      digits: '0101234567001',
      codeKind: 'branch_13',
    });
    expect(normalizeSignCounterpartyMst('0101234567-002')).toEqual({
      normalizedTaxCode: '0101234567-002',
      digits: '0101234567002',
      codeKind: 'branch_13',
    });
  });

  it('PDPL 91/2025/QH15 Guard rejects 12-digit personal CCCD deterministically', () => {
    try {
      normalizeSignCounterpartyMst('079095001234');
      expect.unreachable('Expected CITIZEN_ID_NOT_ALLOWED');
    } catch (error) {
      expect(error).toBeInstanceOf(DomainError);
      expect((error as DomainError).code).toBe('CITIZEN_ID_NOT_ALLOWED');
      expect((error as DomainError).httpStatus).toBe(422);
    }
  });

  it('rejects malformed tax codes and -000 branch suffix with INVALID_TAX_CODE', () => {
    for (const bad of ['12345', '01012345678901', 'ABC1234567', '0101234567-000', '0101234567000']) {
      try {
        normalizeSignCounterpartyMst(bad);
        expect.unreachable(`Expected INVALID_TAX_CODE for ${bad}`);
      } catch (error) {
        expect(error).toBeInstanceOf(DomainError);
        expect((error as DomainError).code).toBe('INVALID_TAX_CODE');
        expect((error as DomainError).httpStatus).toBe(422);
      }
    }
  });

  it('classifies Vietnamese and English operating statuses accurately', () => {
    expect(classifyVietnamTaxStatus('Đang hoạt động (đã được cấp GCN ĐKT)')).toEqual({
      taxStatus: 'active',
      inactiveWarning: false,
    });
    expect(classifyVietnamTaxStatus('Người nộp thuế ngừng hoạt động nhưng chưa hoàn thành thủ tục đóng MST')).toEqual({
      taxStatus: 'inactive',
      inactiveWarning: true,
    });
    expect(classifyVietnamTaxStatus('Không còn hoạt động tại địa chỉ đã đăng ký')).toEqual({
      taxStatus: 'inactive',
      inactiveWarning: true,
    });
    expect(classifyVietnamTaxStatus('Tạm ngừng kinh doanh')).toEqual({
      taxStatus: 'inactive',
      inactiveWarning: true,
    });
    expect(classifyVietnamTaxStatus('Dissolved')).toEqual({
      taxStatus: 'inactive',
      inactiveWarning: true,
    });
    expect(classifyVietnamTaxStatus('Chưa hoạt động')).toEqual({
      taxStatus: 'unknown',
      inactiveWarning: false,
    });
    expect(classifyVietnamTaxStatus(null)).toEqual({
      taxStatus: 'unknown',
      inactiveWarning: false,
    });
  });
});

type Pool = ReturnType<typeof createPool>;

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('eSign Wave 53D sign.counterparty.lookup_mst on PostgreSQL 17 (#12996)', () => {
  const dbName = `ludy_test_sign_w53d_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: Pool | undefined;
  let appPool: Pool | undefined;
  let runtime: Runtime;

  let orgA = '';
  let orgB = '';
  let ownerA = '';
  let memberA = '';
  let viewerA = '';
  let ownerB = '';

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

  async function ingestPdf(actorUserId: string, orgId: string, tag: string): Promise<{ fileId: string }> {
    const bytes = Uint8Array.from(
      Buffer.from(`%PDF-1.4\n% sign-w53d-${tag}\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<<>>\n%%EOF\n`, 'utf8'),
    );
    const sha256 = sha256Hex(bytes);
    const storageKey = fileKey(orgId, sha256);
    const generation = contentGeneration(sha256);
    const { fileId } = await runtime.execute<{ fileId: string }>(
      'kernel.file.ingest',
      {
        filename: `${tag}.pdf`,
        contentType: 'application/pdf',
        sizeBytes: bytes.byteLength,
        sha256,
        storageKey,
        generation,
        source: 'sign_document',
      },
      { actor: asUser(actorUserId), orgId },
    );
    return { fileId };
  }

  async function adminReplica(queryText: string, params: unknown[]): Promise<void> {
    const client = await adminPool!.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL session_replication_role = replica');
      await client.query(queryText, params);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  beforeAll(async () => {
    const rootPool = createPool({ connectionString: ADMIN as string, max: 1 });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'w53d-app-pw', ludy_worker: 'w53d-worker-pw' });

    const login = (username: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = username;
      u.password = password;
      return u.toString();
    };
    adminPool = createPool({ connectionString: adminUrl, max: 3 });
    appPool = createPool({ connectionString: login('ludy_app', 'w53d-app-pw'), max: 6 });

    const manifests = [kernelManifest.tables, signManifest.tables];
    const appDb = createDb(appPool);

    runtime = new Runtime(appDb, { manifests })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: signCommands, queries: signQueries });

    ownerA = await upsertIdentity(appDb, { issuer: 'w53d', subject: 'ownerA', email: 'owner-a@w53d.test', name: 'Owner A' });
    memberA = await upsertIdentity(appDb, { issuer: 'w53d', subject: 'memberA', email: 'member-a@w53d.test', name: 'Member A' });
    viewerA = await upsertIdentity(appDb, { issuer: 'w53d', subject: 'viewerA', email: 'viewer-a@w53d.test', name: 'Viewer A' });
    ownerB = await upsertIdentity(appDb, { issuer: 'w53d', subject: 'ownerB', email: 'owner-b@w53d.test', name: 'Owner B' });

    orgA = (await createOrg(runtime, asUser(ownerA), 'Org W53D A')).orgId;
    orgB = (await createOrg(runtime, asUser(ownerB), 'Org W53D B')).orgId;

    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1::uuid, $2::uuid, 'member'), ($1::uuid, $3::uuid, 'viewer')`,
      [orgA, memberA, viewerA],
    );

    // Seed first-party CRM organization party in orgA (MST 0101234567) and a person party (must be skipped).
    await adminReplica(
      `INSERT INTO ludy_kernel.party (org_id, kind, name, tax_code, address)
       VALUES
         ($1::uuid, 'organization', 'Công ty TNHH Sao Mai', '0101234567', '12 Lê Lợi, Quận 1, TP.HCM'),
         ($1::uuid, 'person', 'Nguyễn Văn Cá Nhân', '0109990001', '1 Đường Cá Nhân')`,
      [orgA],
    );

    // Seed confirmed eSign counterparty obligation in orgA (digits-only MST 0309876543001) on a normal envelope.
    const normalPdf = await ingestPdf(ownerA, orgA, 'normal');
    const normalEnv = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      { title: 'Hợp đồng dịch vụ B', sourceFileId: normalPdf.fileId, sourceKind: 'standalone', routingMode: 'parallel' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await adminReplica(
      `INSERT INTO ludy_sign.envelope_obligation (org_id, envelope_id, counterparty_name, counterparty_tax_code, status, confirmed_at)
       VALUES ($1::uuid, $2::uuid, 'Công ty CP Bình Minh Chi nhánh 1', '0309876543001', 'confirmed', now())`,
      [orgA, normalEnv.envelopeId],
    );

    // Seed unconfirmed proposed obligation (must NOT be returned).
    const proposedPdf = await ingestPdf(ownerA, orgA, 'proposed');
    const proposedEnv = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      { title: 'Hợp đồng đề xuất', sourceFileId: proposedPdf.fileId, sourceKind: 'standalone', routingMode: 'parallel' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await adminReplica(
      `INSERT INTO ludy_sign.envelope_obligation (org_id, envelope_id, counterparty_name, counterparty_tax_code, status)
       VALUES ($1::uuid, $2::uuid, 'Công ty Chưa Xác Nhận', '0311112222', 'proposed')`,
      [orgA, proposedEnv.envelopeId],
    );

    // Seed confirmed HR contract obligation created by ownerA (memberA must NOT see it).
    const hrPdf = await ingestPdf(ownerA, orgA, 'hr');
    const hrEnv = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      {
        title: 'Hợp đồng lao động mật',
        sourceFileId: hrPdf.fileId,
        sourceKind: 'hr_contract',
        sourceId: randomUUID(),
        routingMode: 'parallel',
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await adminReplica(
      `INSERT INTO ludy_sign.envelope_obligation (org_id, envelope_id, counterparty_name, counterparty_tax_code, status, confirmed_at)
       VALUES ($1::uuid, $2::uuid, 'Đối tác HR Nội Bộ', '0322223333', 'confirmed', now())`,
      [orgA, hrEnv.envelopeId],
    );

    // Seed fresh tax_lookup_cache rows in orgA:
    //   - 0309998888: inactive corporate MST
    //   - 0307776666: household business (must be ignored)
    await adminReplica(
      `INSERT INTO ludy_kernel.tax_lookup_cache (org_id, tax_code, found, name, address, status_text, source, fetched_at, expires_at)
       VALUES
         ($1::uuid, '0309998888', true, 'Công ty TNHH Đã Đóng Cửa', '99 Nguyễn Trãi, Hà Nội', 'Người nộp thuế ngừng hoạt động', 'casso', now(), now() + interval '24 hours'),
         ($1::uuid, '0307776666', true, 'Hộ kinh doanh Minh Tâm', '10 Trần Hưng Đạo', 'Đang hoạt động', 'casso', now(), now() + interval '24 hours')`,
      [orgA],
    );
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
    if (!ADMIN) return;
    const rootPool = createPool({ connectionString: ADMIN, max: 1 });
    await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootPool.end();
  });

  it('resolves first-party crm.party company hit at 0 ms offline, skips person parties, and respects org B RLS isolation', async () => {
    const resA = await runtime.query<SignCounterpartyMstLookupResult>(
      'sign.counterparty.lookup_mst',
      { taxCode: '0101234567' },
      { actor: asUser(memberA), orgId: orgA },
    );
    expect(resA.found).toBe(true);
    expect(resA.source).toBe('crm_party');
    expect(resA.normalizedTaxCode).toBe('0101234567');
    expect(resA.legalName).toBe('Công ty TNHH Sao Mai');
    expect(resA.address).toBe('12 Lê Lợi, Quận 1, TP.HCM');
    expect(resA.externalLookupAttempted).toBe(false);

    // Person party with tax_code must NOT be returned as a corporate counterparty.
    const personRes = await runtime.query<SignCounterpartyMstLookupResult>(
      'sign.counterparty.lookup_mst',
      { taxCode: '0109990001' },
      { actor: asUser(memberA), orgId: orgA },
    );
    expect(personRes.found).toBe(false);

    // Org B cannot see Org A's CRM party, eSign history, or tax cache.
    const resB = await runtime.query<SignCounterpartyMstLookupResult>(
      'sign.counterparty.lookup_mst',
      { taxCode: '0101234567' },
      { actor: asUser(ownerB), orgId: orgB },
    );
    expect(resB.found).toBe(false);
    expect(resB.source).toBe('none');
    expect(resB.externalLookupNote).toBe('disabled');
  });

  it('resolves confirmed ludy_sign history, ignores unconfirmed proposals, and enforces HR confidentiality', async () => {
    const confirmed = await runtime.query<SignCounterpartyMstLookupResult>(
      'sign.counterparty.lookup_mst',
      { taxCode: '0309876543001' },
      { actor: asUser(memberA), orgId: orgA },
    );
    expect(confirmed.found).toBe(true);
    expect(confirmed.source).toBe('sign_history');
    expect(confirmed.normalizedTaxCode).toBe('0309876543-001');
    expect(confirmed.codeKind).toBe('branch_13');
    expect(confirmed.legalName).toBe('Công ty CP Bình Minh Chi nhánh 1');

    const proposed = await runtime.query<SignCounterpartyMstLookupResult>(
      'sign.counterparty.lookup_mst',
      { taxCode: '0311112222' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(proposed.found).toBe(false);

    // memberA cannot see ownerA's HR contract counterparty MST; ownerA can.
    const hrAsMember = await runtime.query<SignCounterpartyMstLookupResult>(
      'sign.counterparty.lookup_mst',
      { taxCode: '0322223333' },
      { actor: asUser(memberA), orgId: orgA },
    );
    expect(hrAsMember.found).toBe(false);

    const hrAsOwner = await runtime.query<SignCounterpartyMstLookupResult>(
      'sign.counterparty.lookup_mst',
      { taxCode: '0322223333' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(hrAsOwner.found).toBe(true);
    expect(hrAsOwner.source).toBe('sign_history');
  });

  it('returns tax_lookup_cache inactive warning and skips household cached rows', async () => {
    const inactive = await runtime.query<SignCounterpartyMstLookupResult>(
      'sign.counterparty.lookup_mst',
      { taxCode: '0309998888' },
      { actor: asUser(memberA), orgId: orgA },
    );
    expect(inactive.found).toBe(true);
    expect(inactive.source).toBe('tax_cache');
    expect(inactive.legalName).toBe('Công ty TNHH Đã Đóng Cửa');
    expect(inactive.taxStatus).toBe('inactive');
    expect(inactive.inactiveWarning).toBe(true);

    const household = await runtime.query<SignCounterpartyMstLookupResult>(
      'sign.counterparty.lookup_mst',
      { taxCode: '0307776666' },
      { actor: asUser(memberA), orgId: orgA },
    );
    expect(household.found).toBe(false);
    expect(household.source).toBe('none');
  });

  it('rejects 12-digit personal CCCD, viewer role, and sign-module-off orgs', async () => {
    await expect(
      runtime.query(
        'sign.counterparty.lookup_mst',
        { taxCode: '079095001234', deploymentExternalEnabled: true },
        { actor: asUser(ownerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'CITIZEN_ID_NOT_ALLOWED', httpStatus: 422 });

    await expect(
      runtime.query(
        'sign.counterparty.lookup_mst',
        { taxCode: '0101234567' },
        { actor: asUser(viewerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', httpStatus: 403 });

    // Disable sign module on orgB and confirm MODULE_OFF (404).
    await adminPool!.query(
      `UPDATE ludy_kernel.tenant SET apps_off = ARRAY['sign']::text[] WHERE org_id = $1::uuid`,
      [orgB],
    );
    try {
      await expect(
        runtime.query(
          'sign.counterparty.lookup_mst',
          { taxCode: '0101234567' },
          { actor: asUser(ownerB), orgId: orgB },
        ),
      ).rejects.toMatchObject({ code: 'MODULE_OFF', httpStatus: 404 });
    } finally {
      await adminPool!.query(
        `UPDATE ludy_kernel.tenant SET apps_off = ARRAY[]::text[] WHERE org_id = $1::uuid`,
        [orgB],
      );
    }
  });

  it('reports org_disabled vs ready for external fallback when deploymentExternalEnabled is true', async () => {
    const orgOff = await runtime.query<SignCounterpartyMstLookupResult>(
      'sign.counterparty.lookup_mst',
      { taxCode: '0399991111', deploymentExternalEnabled: true },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(orgOff.found).toBe(false);
    expect(orgOff.externalLookupAvailable).toBe(true);
    expect(orgOff.externalLookupNote).toBe('org_disabled');

    await adminPool!.query(
      `UPDATE ludy_kernel.tenant SET tax_lookup_enabled = true WHERE org_id = $1::uuid`,
      [orgA],
    );
    try {
      const orgOn = await runtime.query<SignCounterpartyMstLookupResult>(
        'sign.counterparty.lookup_mst',
        { taxCode: '0399991111', deploymentExternalEnabled: true },
        { actor: asUser(ownerA), orgId: orgA },
      );
      expect(orgOn.found).toBe(false);
      expect(orgOn.externalLookupAvailable).toBe(true);
      expect(orgOn.externalLookupNote).toBeNull();
    } finally {
      await adminPool!.query(
        `UPDATE ludy_kernel.tenant SET tax_lookup_enabled = false WHERE org_id = $1::uuid`,
        [orgA],
      );
    }
  });
});
