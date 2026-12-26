// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for Wave 43B Slice 1 (#12912):
// Project Equipment, Machinery & Shared Tool Check-Out / Return Log Backend.
// Covers:
//   1) Static boundary guard: zero cross-schema SQL (ludy_finance/ludy_crm/ludy_sign) or cross-module imports.
//   2) Decimal.js rental math unit checks (VND 0dp and USD 2dp).
//   3) Asset catalog CRUD, auto-coding, duplicate-code 409, optimistic concurrency, RBAC, checked-out status guard,
//      and delete restriction when checkout history exists.
//   4) Checkout create/update/return/lost_damaged/cancel, single-active-checkout double-booking prevention across
//      projects, overdue calculation, manager-only RBAC, template & archived project guards.
//   5) Optional human-approved project_expense handoff (category='equipment'), currency/zero guards, and linked
//      expense edit/delete 409 lock.
//   6) Condition photos (attach/download_meta/delete, org storage-key enforcement, cancelled checkout lock,
//      AFTER DELETE blob cleanup trigger).
//   7) Private project isolation (zero private checkout metadata leakage on org catalog), cross-org isolation,
//      PDPL personal-data erasure, and ludy_kernel.org_purge (including photo blob_keys collection).
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import {
  EXPORT_TABLES,
  createOrg,
  kernelCommands,
  kernelManifest,
  kernelQueries,
  upsertIdentity,
} from '@ludy/kernel';
import {
  zProjectEquipmentAssetDeleteResult,
  zProjectEquipmentAssetDetail,
  zProjectEquipmentAssetListResult,
  zProjectEquipmentAssetMutateResult,
  zProjectEquipmentCheckoutDetail,
  zProjectEquipmentCheckoutListResult,
  zProjectEquipmentCheckoutMutateResult,
  zProjectEquipmentCheckoutSummaryResult,
  zProjectEquipmentPhotoDeleteResult,
  type ProjectEquipmentAssetDeleteResult,
  type ProjectEquipmentAssetDetail,
  type ProjectEquipmentAssetListResult,
  type ProjectEquipmentAssetMutateResult,
  type ProjectEquipmentCheckoutDetail,
  type ProjectEquipmentCheckoutListResult,
  type ProjectEquipmentCheckoutMutateResult,
  type ProjectEquipmentCheckoutSummaryResult,
  type ProjectEquipmentPhotoDeleteResult,
} from '@ludy/kernel-contract';
import { DomainError, Runtime, defineCommand, type UserActor } from '@ludy/kernel-runtime';
import {
  computeEquipmentRentalTotal,
  projectsCommands,
  projectsManifest,
  projectsQueries,
  type ProjectEquipmentPhotoDownloadMeta,
  type ProjectEquipmentPhotoMutateResult,
} from '../src/index.ts';

type Pool = ReturnType<typeof createPool>;
interface QueryClient {
  query: Pool['query'];
}

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const EQUIPMENT_SOURCE = fileURLToPath(new URL('../src/equipment.ts', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

async function expectErrorCode(promise: Promise<unknown>, code: string): Promise<void> {
  try {
    await promise;
    expect.fail(`expected rejection with code ${code}`);
  } catch (err) {
    expect(err).toBeInstanceOf(DomainError);
    expect((err as DomainError).code).toBe(code);
  }
}

describe('Wave 43B Slice 1 boundary & math checks (#12912)', () => {
  it('contains zero cross-schema SQL and zero imports from finance, crm, or sign modules', () => {
    const rawSource = readFileSync(EQUIPMENT_SOURCE, 'utf8');
    const codeOnly = rawSource
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
    expect(codeOnly).not.toMatch(/\bludy_finance\b/);
    expect(codeOnly).not.toMatch(/\bludy_crm\b/);
    expect(codeOnly).not.toMatch(/\bludy_sign\b/);
    expect(codeOnly).not.toMatch(/modules\/finance|modules\/crm|modules\/sign/);
    expect(codeOnly).not.toMatch(/@ludy\/mod-finance|@ludy\/mod-crm|@ludy\/mod-sign/);
  });

  it('registers all 3 Wave 43B tables in offboarding EXPORT_TABLES', () => {
    const keys = Object.keys(EXPORT_TABLES);
    expect(keys).toContain('projects.project_equipment_assets');
    expect(keys).toContain('projects.project_equipment_checkouts');
    expect(keys).toContain('projects.project_equipment_photos');
  });

  it('computes rental totals strictly via decimal.js (0dp VND, 2dp USD)', () => {
    expect(
      computeEquipmentRentalTotal({
        dailyRentalRate: '350000.00',
        rentalDays: 4,
        currency: 'VND',
      }).rentalTotal,
    ).toBe('1400000.00');

    expect(
      computeEquipmentRentalTotal({
        dailyRentalRate: '19.99',
        rentalDays: 3,
        currency: 'USD',
      }).rentalTotal,
    ).toBe('59.97');

    expect(
      computeEquipmentRentalTotal({
        dailyRentalRate: '250000.00',
        rentalDays: 0,
        currency: 'VND',
      }).rentalTotal,
    ).toBe('0.00');
  });
});

suite('Wave 43B Slice 1 (#12912): equipment catalog, check-out/return log, rental expense & photos', () => {
  const dbName = `ludy_test_w43b_s1_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminPool: Pool | undefined;
  let appPool: Pool | undefined;
  let workerPool: Pool | undefined;
  let db: Db;
  let rt: Runtime;
  let workerRt: Runtime;

  const asUser = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal1',
    sessionId: randomUUID(),
  });
  const asMfa = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal2',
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
    const email = `${tag}-${randomUUID().slice(0, 8)}@w43b-s1.test`;
    const userId = await upsertIdentity(db, {
      issuer: 'ludy-auth',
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
    const inv = await rt.execute<{ acceptPath: string }>(
      'kernel.member.invite.create',
      { email, role },
      { actor: asMfa(ownerId), orgId, idempotencyKey: randomUUID() },
    );
    await rt.executeOrgless(
      'kernel.member.invite.accept',
      { token: inv.acceptPath.split('#')[1] },
      { actor: asUser(userId) },
    );
  }

  const exec = <T>(orgId: string, userId: string, command: string, input: unknown) =>
    rt.execute<T>(command, input, { actor: asUser(userId), orgId, idempotencyKey: randomUUID() });

  const query = <T>(orgId: string, userId: string, name: string, input: unknown) =>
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
    await setRolePasswords(adminUrl, { ludy_app: 'w43b-s1-app-pw', ludy_worker: 'w43b-s1-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'w43b-s1-app-pw';

    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'w43b-s1-worker-pw';

    adminPool = createPool({ connectionString: adminUrl, max: 2 });
    appPool = createPool({ connectionString: appUrl.toString(), max: 6 });
    workerPool = createPool({ connectionString: workerUrl.toString(), max: 2 });
    db = createDb(appPool);

    const manifests = [kernelManifest.tables, projectsManifest.tables];
    rt = new Runtime(db, {
      manifests,
      stepUp: 'required',
    }).register({
      commands: [...kernelCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...projectsQueries],
    });

    const testOrgPurgeCommand = defineCommand({
      name: 'kernel.org.purge',
      input: z.strictObject({ minDays: z.number().int() }),
      risk: 'R3',
      sideEffect: 'irreversible',
      access: 'system',
      handler: async (
        ctx,
        input,
      ): Promise<{
        outcome: string;
        counts: { deleted?: Record<string, number> };
        blobKeys: string[];
      }> => {
        const { rows } = await sql<{
          outcome: string;
          counts: { deleted?: Record<string, number> };
          blob_keys: string[];
        }>`SELECT outcome, counts, blob_keys FROM ludy_kernel.org_purge(${input.minDays}::int)`.execute(ctx.trx);
        const row = rows[0]!;
        return { outcome: row.outcome, counts: row.counts, blobKeys: row.blob_keys };
      },
    });

    workerRt = new Runtime(createDb(workerPool), { manifests }).register({
      commands: [...kernelCommands, ...projectsCommands, testOrgPurgeCommand],
      queries: [...kernelQueries({ inboundDomain: null }), ...projectsQueries],
    });
  }, 120_000);

  afterAll(async () => {
    await Promise.allSettled([appPool?.end(), workerPool?.end(), adminPool?.end()]);
    if (!ADMIN) return;
    const root = createPool({ connectionString: ADMIN, max: 1 });
    try {
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    } finally {
      await root.end();
    }
  }, 30_000);

  it('enforces catalog RBAC, single-active-checkout double-booking guard, decimal rental expense handoff, photos, private isolation, PDPL erase, and org_purge', async () => {
    const owner = await newPerson('owner');
    const admin = await newPerson('admin');
    const pmMember = await newPerson('pm');
    const regularMember = await newPerson('member');
    const viewer = await newPerson('viewer');
    const outsider = await newPerson('outsider');

    const { orgId } = await createOrg(rt, asUser(owner.userId), 'Cong Ty Thiet Bi A');
    const { orgId: otherOrgId } = await createOrg(rt, asUser(outsider.userId), 'Cong Ty Khac B');

    await inviteAndAccept(owner.userId, orgId, admin.email, admin.userId, 'admin');
    await inviteAndAccept(owner.userId, orgId, pmMember.email, pmMember.userId, 'member');
    await inviteAndAccept(owner.userId, orgId, regularMember.email, regularMember.userId, 'member');
    await inviteAndAccept(owner.userId, orgId, viewer.email, viewer.userId, 'viewer');

    const projectA = await exec<{ projectId: string }>(orgId, owner.userId, 'projects.project.create', {
      name: 'Du an Thi cong A',
      ownerUserId: pmMember.userId,
      budgetCurrency: 'VND',
      budgetAmount: '50000000.00',
    });
    const projectB = await exec<{ projectId: string }>(orgId, owner.userId, 'projects.project.create', {
      name: 'Du an Thi cong B',
      ownerUserId: owner.userId,
      budgetCurrency: 'USD',
      budgetAmount: '10000.00',
    });
    const privateProject = await exec<{ projectId: string }>(
      orgId,
      owner.userId,
      'projects.project.create',
      {
        name: 'Du an Rieng tu Bi mat',
        visibility: 'private',
        memberUserIds: [owner.userId],
        budgetCurrency: 'VND',
      },
    );
    const templateProject = await exec<{ templateId: string }>(
      orgId,
      owner.userId,
      'projects.template.create',
      {
        name: 'Mau du an chuan',
        tasks: [{ title: 'Kiem tra thiet bi' }],
      },
    );

    // -----------------------------------------------------------------------
    // 1. Asset Catalog CRUD, Auto-Code, Duplicate-Code, Stale Lock & RBAC
    // -----------------------------------------------------------------------
    await expectErrorCode(
      exec(orgId, pmMember.userId, 'projects.equipment_asset.create', {
        name: 'Member cannot create catalog asset',
      }),
      'FORBIDDEN',
    );
    await expectErrorCode(
      exec(orgId, viewer.userId, 'projects.equipment_asset.create', {
        name: 'Viewer cannot create catalog asset',
      }),
      'FORBIDDEN',
    );

    const drillCreated = zProjectEquipmentAssetMutateResult.parse(
      await exec<ProjectEquipmentAssetMutateResult>(
        orgId,
        owner.userId,
        'projects.equipment_asset.create',
        {
          name: 'May khoan be tong Bosch GBH 2-26',
          category: 'power_tool',
          ownershipKind: 'rented',
          serialNumber: 'SN-BOSCH-9981',
          vendorName: 'Cong ty Cho Thue May Minh Anh',
          dailyRentalRate: '350000.00',
          currency: 'VND',
          notes: 'Lien he bao tri: tech.lead@example.com',
        },
      ),
    );
    expect(drillCreated.asset.code).toBe('EQ-001');
    expect(drillCreated.asset.status).toBe('available');
    expect(drillCreated.asset.dailyRentalRate).toBe('350000.00');

    const cameraCreated = zProjectEquipmentAssetMutateResult.parse(
      await exec<ProjectEquipmentAssetMutateResult>(
        orgId,
        admin.userId,
        'projects.equipment_asset.create',
        {
          code: 'CAM-01',
          name: 'Sony FX3 Cinema Camera',
          category: 'av_event',
          ownershipKind: 'owned',
          dailyRentalRate: '25.50',
          currency: 'USD',
        },
      ),
    );
    expect(cameraCreated.asset.code).toBe('CAM-01');

    const unusedAsset = zProjectEquipmentAssetMutateResult.parse(
      await exec<ProjectEquipmentAssetMutateResult>(
        orgId,
        admin.userId,
        'projects.equipment_asset.create',
        {
          name: 'May cat cam tay chua dung',
          category: 'power_tool',
          status: 'maintenance',
        },
      ),
    );
    expect(unusedAsset.asset.code).toBe('EQ-002');

    // Duplicate asset code rejected with 409.
    await expectErrorCode(
      exec(orgId, owner.userId, 'projects.equipment_asset.create', {
        code: 'CAM-01',
        name: 'Duplicate code',
      }),
      'PROJECT_EQUIPMENT_ASSET_CODE_EXISTS',
    );

    // All org members (including viewer) can read catalog custody metadata, while dailyRentalRate is redacted for non-admins.
    const viewerCatalog = zProjectEquipmentAssetListResult.parse(
      await query<ProjectEquipmentAssetListResult>(
        orgId,
        viewer.userId,
        'projects.equipment_asset.list',
        { search: 'Bosch' },
      ),
    );
    expect(viewerCatalog.canManageCatalog).toBe(false);
    expect(viewerCatalog.items).toHaveLength(1);
    expect(viewerCatalog.items[0]!.code).toBe('EQ-001');
    expect(viewerCatalog.items[0]!.dailyRentalRate).toBeNull();

    // Optimistic concurrency mismatch on asset update.
    await expectErrorCode(
      exec(orgId, owner.userId, 'projects.equipment_asset.update', {
        assetId: drillCreated.asset.id,
        expectedUpdatedAt: '2020-01-01T00:00:00.000Z',
        notes: 'stale write',
      }),
      'PROJECT_EQUIPMENT_ASSET_STALE',
    );

    // Changing currency on a non-zero asset rate without an explicit new dailyRentalRate is rejected.
    await expectErrorCode(
      exec(orgId, owner.userId, 'projects.equipment_asset.update', {
        assetId: drillCreated.asset.id,
        currency: 'USD',
      }),
      'INVALID',
    );

    // -----------------------------------------------------------------------
    // 2. Checkout Create, Double-Booking Guard, Custodian Validation, RBAC
    // -----------------------------------------------------------------------
    // Regular non-owner member and viewer cannot create checkouts on project A.
    await expectErrorCode(
      exec(orgId, regularMember.userId, 'projects.equipment_checkout.create', {
        projectId: projectA.projectId,
        assetId: drillCreated.asset.id,
      }),
      'FORBIDDEN',
    );
    await expectErrorCode(
      exec(orgId, viewer.userId, 'projects.equipment_checkout.create', {
        projectId: projectA.projectId,
        assetId: drillCreated.asset.id,
      }),
      'FORBIDDEN',
    );

    // Template project rejects checkouts.
    await expectErrorCode(
      exec(orgId, owner.userId, 'projects.equipment_checkout.create', {
        projectId: templateProject.templateId,
        assetId: drillCreated.asset.id,
      }),
      'PROJECT_TEMPLATE_FORBIDDEN',
    );

    // Asset in maintenance status cannot be checked out.
    await expectErrorCode(
      exec(orgId, pmMember.userId, 'projects.equipment_checkout.create', {
        projectId: projectA.projectId,
        assetId: unusedAsset.asset.id,
      }),
      'PROJECT_EQUIPMENT_ASSET_NOT_AVAILABLE',
    );

    // Outsider user is rejected as custodianMemberId.
    await expectErrorCode(
      exec(orgId, pmMember.userId, 'projects.equipment_checkout.create', {
        projectId: projectA.projectId,
        assetId: drillCreated.asset.id,
        custodianMemberId: outsider.userId,
      }),
      'PROJECT_EQUIPMENT_CHECKOUT_CUSTODIAN_NOT_FOUND',
    );

    // Overriding currency without an explicit new rate on a non-zero asset rate is rejected.
    await expectErrorCode(
      exec(orgId, pmMember.userId, 'projects.equipment_checkout.create', {
        projectId: projectA.projectId,
        assetId: drillCreated.asset.id,
        currency: 'USD',
      }),
      'INVALID',
    );

    // Future checkedOutAt beyond clock-skew allowance is rejected.
    await expectErrorCode(
      exec(orgId, pmMember.userId, 'projects.equipment_checkout.create', {
        projectId: projectA.projectId,
        assetId: drillCreated.asset.id,
        checkedOutAt: '2099-01-01T00:00:00.000Z',
      }),
      'INVALID',
    );

    // expectedReturnDate earlier than checkedOutAt VN date is rejected.
    await expectErrorCode(
      exec(orgId, pmMember.userId, 'projects.equipment_checkout.create', {
        projectId: projectA.projectId,
        assetId: drillCreated.asset.id,
        checkedOutAt: '2026-12-05T08:00:00.000Z',
        expectedReturnDate: '2026-12-04',
      }),
      'INVALID',
    );

    // Project owner (pmMember) successfully checks out EQ-001 on project A.
    const checkedOutAt = '2026-12-01T08:00:00.000Z';
    const checkout1 = zProjectEquipmentCheckoutMutateResult.parse(
      await exec<ProjectEquipmentCheckoutMutateResult>(
        orgId,
        pmMember.userId,
        'projects.equipment_checkout.create',
        {
          projectId: projectA.projectId,
          assetId: drillCreated.asset.id,
          custodianMemberId: regularMember.userId,
          custodianName: 'Nguyen Van Hung (tech.lead@example.com)',
          checkedOutAt,
          expectedReturnDate: '2026-12-03',
          checkoutCondition: 'good',
          checkoutNote: 'Giao ra cong truong tang 3, lien he tech.lead@example.com',
        },
      ),
    );
    expect(checkout1.checkout.checkoutNumber).toBe('EQC-001');
    expect(checkout1.checkout.status).toBe('checked_out');
    expect(checkout1.checkout.overdue).toBe(true);
    expect(checkout1.asset.status).toBe('checked_out');
    expect(checkout1.asset.activeCheckout?.checkoutId).toBe(checkout1.checkout.id);
    expect(checkout1.summary.activeCheckouts).toBe(1);
    expect(checkout1.summary.overdueCheckouts).toBe(1);

    // Double-booking the same asset on Project B is blocked with 409.
    await expectErrorCode(
      exec(orgId, owner.userId, 'projects.equipment_checkout.create', {
        projectId: projectB.projectId,
        assetId: drillCreated.asset.id,
      }),
      'PROJECT_EQUIPMENT_ASSET_CHECKED_OUT',
    );

    // Admin cannot directly change asset status or delete while checked out.
    await expectErrorCode(
      exec(orgId, owner.userId, 'projects.equipment_asset.update', {
        assetId: drillCreated.asset.id,
        status: 'available',
      }),
      'PROJECT_EQUIPMENT_ASSET_CHECKED_OUT',
    );
    await expectErrorCode(
      exec(orgId, owner.userId, 'projects.equipment_asset.delete', {
        assetId: drillCreated.asset.id,
      }),
      'PROJECT_EQUIPMENT_ASSET_CHECKED_OUT',
    );

    // Update active checkout metadata with optimistic concurrency check.
    await expectErrorCode(
      exec(orgId, pmMember.userId, 'projects.equipment_checkout.update', {
        projectId: projectA.projectId,
        checkoutId: checkout1.checkout.id,
        expectedUpdatedAt: '2020-01-01T00:00:00.000Z',
        checkoutNote: 'stale',
      }),
      'PROJECT_EQUIPMENT_CHECKOUT_STALE',
    );

    // Changing checkout currency without an explicit new dailyRentalRate is rejected.
    await expectErrorCode(
      exec(orgId, pmMember.userId, 'projects.equipment_checkout.update', {
        projectId: projectA.projectId,
        checkoutId: checkout1.checkout.id,
        currency: 'USD',
      }),
      'INVALID',
    );

    const updatedCheckout1 = zProjectEquipmentCheckoutMutateResult.parse(
      await exec<ProjectEquipmentCheckoutMutateResult>(
        orgId,
        pmMember.userId,
        'projects.equipment_checkout.update',
        {
          projectId: projectA.projectId,
          checkoutId: checkout1.checkout.id,
          expectedUpdatedAt: checkout1.checkout.updatedAt,
          checkoutCondition: 'fair',
        },
      ),
    );
    expect(updatedCheckout1.checkout.checkoutCondition).toBe('fair');

    // -----------------------------------------------------------------------
    // 3. Condition Photos: Attach, Download Meta, Bad Key Guard, Delete Cleanup Trigger
    // -----------------------------------------------------------------------
    const photo1Id = randomUUID();
    const photo1Key = `projects/${orgId}/${photo1Id}`;
    const photo1Sha = createHash('sha256').update('fake-png-bytes-1').digest('hex');

    // Mismatched storage key rejected.
    await expectErrorCode(
      exec(orgId, pmMember.userId, 'projects.equipment_photo.attach', {
        projectId: projectA.projectId,
        checkoutId: checkout1.checkout.id,
        photoId: photo1Id,
        kind: 'checkout',
        storageKey: `projects/${otherOrgId}/${photo1Id}`,
        filename: 'checkout.png',
        mimeType: 'image/png',
        byteSize: 1234,
        sha256: photo1Sha,
      }),
      'INVALID',
    );

    const attached1 = await exec<ProjectEquipmentPhotoMutateResult>(
      orgId,
      pmMember.userId,
      'projects.equipment_photo.attach',
      {
        projectId: projectA.projectId,
        checkoutId: checkout1.checkout.id,
        photoId: photo1Id,
        kind: 'checkout',
        storageKey: photo1Key,
        filename: 'before (tech.lead@example.com).png',
        mimeType: 'image/png',
        byteSize: 2048,
        sha256: photo1Sha,
        caption: 'Tinh trang truoc khi giao tech.lead@example.com',
      },
    );
    expect(attached1.photo.id).toBe(photo1Id);

    const photo2Id = randomUUID();
    const photo2Key = `projects/${orgId}/${photo2Id}`;
    const photo2Sha = createHash('sha256').update('fake-png-bytes-2').digest('hex');
    await exec<ProjectEquipmentPhotoMutateResult>(
      orgId,
      pmMember.userId,
      'projects.equipment_photo.attach',
      {
        projectId: projectA.projectId,
        checkoutId: checkout1.checkout.id,
        photoId: photo2Id,
        kind: 'return',
        storageKey: photo2Key,
        filename: 'return-photo.jpg',
        mimeType: 'image/jpeg',
        byteSize: 4096,
        sha256: photo2Sha,
        caption: 'Anh luc tra may',
      },
    );

    const meta1 = await query<ProjectEquipmentPhotoDownloadMeta>(
      orgId,
      viewer.userId,
      'projects.equipment_photo.download_meta',
      { photoId: photo1Id },
    );
    expect(meta1.storageKey).toBe(photo1Key);
    expect(meta1.mimeType).toBe('image/png');

    // Delete photo2 and verify AFTER DELETE trigger queued blob cleanup.
    const photoDeleted = zProjectEquipmentPhotoDeleteResult.parse(
      await exec<ProjectEquipmentPhotoDeleteResult>(
        orgId,
        pmMember.userId,
        'projects.equipment_photo.delete',
        {
          projectId: projectA.projectId,
          checkoutId: checkout1.checkout.id,
          photoId: photo2Id,
        },
      ),
    );
    expect(photoDeleted.deleted).toBe(true);

    const queuedCleanup = await withAdmin((c) =>
      c.query<{ storage_key: string }>(
        `SELECT storage_key FROM ludy_projects.task_attachment_blob_cleanup WHERE org_id = $1 AND storage_key = $2`,
        [orgId, photo2Key],
      ),
    );
    expect(queuedCleanup.rows).toHaveLength(1);

    // -----------------------------------------------------------------------
    // 4. Return Flow, Decimal Rental Calculation & Optional project_expense Handoff
    // -----------------------------------------------------------------------
    // Return earlier than checkedOutAt rejected.
    await expectErrorCode(
      exec(orgId, pmMember.userId, 'projects.equipment_checkout.return', {
        projectId: projectA.projectId,
        checkoutId: checkout1.checkout.id,
        returnedAt: '2026-11-30T08:00:00.000Z',
        returnCondition: 'good',
      }),
      'PROJECT_EQUIPMENT_CHECKOUT_RETURN_BEFORE_CHECKOUT',
    );

    // Zero rental days + recordExpense: true rejected.
    await expectErrorCode(
      exec(orgId, pmMember.userId, 'projects.equipment_checkout.return', {
        projectId: projectA.projectId,
        checkoutId: checkout1.checkout.id,
        returnedAt: '2026-12-05T08:00:00.000Z',
        returnCondition: 'good',
        rentalDays: 0,
        recordExpense: true,
      }),
      'PROJECT_EQUIPMENT_EXPENSE_ZERO_TOTAL',
    );

    // Non-admin project owner cannot retire an org-wide catalog asset or override damaged quarantine during return.
    await expectErrorCode(
      exec(orgId, pmMember.userId, 'projects.equipment_checkout.return', {
        projectId: projectA.projectId,
        checkoutId: checkout1.checkout.id,
        returnedAt: '2026-12-05T08:00:00.000Z',
        returnCondition: 'good',
        nextAssetStatus: 'retired',
      }),
      'FORBIDDEN',
    );
    await expectErrorCode(
      exec(orgId, pmMember.userId, 'projects.equipment_checkout.return', {
        projectId: projectA.projectId,
        checkoutId: checkout1.checkout.id,
        returnedAt: '2026-12-05T08:00:00.000Z',
        outcome: 'lost_damaged',
        returnCondition: 'damaged',
        nextAssetStatus: 'available',
      }),
      'FORBIDDEN',
    );

    // Valid return after 4 days (2026-12-01 -> 2026-12-05) with recordExpense: true.
    const returned1 = zProjectEquipmentCheckoutMutateResult.parse(
      await exec<ProjectEquipmentCheckoutMutateResult>(
        orgId,
        pmMember.userId,
        'projects.equipment_checkout.return',
        {
          projectId: projectA.projectId,
          checkoutId: checkout1.checkout.id,
          returnedAt: '2026-12-05T08:00:00.000Z',
          returnCondition: 'good',
          returnNote: 'Tra may day du, tech.lead@example.com da kiem tra',
          recordExpense: true,
          expenseBillable: true,
        },
      ),
    );
    expect(returned1.checkout.status).toBe('returned');
    expect(returned1.checkout.rentalDays).toBe(4);
    expect(returned1.checkout.rentalTotal).toBe('1400000.00');
    expect(returned1.expenseId).toBeTruthy();
    expect(returned1.checkout.expenseId).toBe(returned1.expenseId);
    expect(returned1.asset.status).toBe('available');
    expect(returned1.summary.returnedCount).toBe(1);
    expect(returned1.summary.rentalTotalsByCurrency).toEqual([
      { currency: 'VND', totalRental: '1400000.00', checkoutCount: 1 },
    ]);

    // Verify created project_expense row has category='equipment' and cannot be directly edited or deleted.
    const expenseRow = await withAdmin((c) =>
      c.query<{ category: string; amount: string; currency: string; billable: boolean }>(
        `SELECT category, amount::text, currency, billable FROM ludy_projects.project_expense WHERE org_id = $1 AND id = $2`,
        [orgId, returned1.expenseId],
      ),
    );
    expect(expenseRow.rows[0]).toEqual({
      category: 'equipment',
      amount: '1400000.0000',
      currency: 'VND',
      billable: true,
    });

    await expectErrorCode(
      exec(orgId, pmMember.userId, 'projects.expense.update', {
        projectId: projectA.projectId,
        expenseId: returned1.expenseId,
        title: 'Tamper linked expense',
      }),
      'PROJECT_EXPENSE_LINKED_EQUIPMENT_CHECKOUT',
    );
    await expectErrorCode(
      exec(orgId, pmMember.userId, 'projects.expense.delete', {
        projectId: projectA.projectId,
        expenseId: returned1.expenseId,
      }),
      'PROJECT_EXPENSE_LINKED_EQUIPMENT_CHECKOUT',
    );

    // Returning again is locked.
    await expectErrorCode(
      exec(orgId, pmMember.userId, 'projects.equipment_checkout.return', {
        projectId: projectA.projectId,
        checkoutId: checkout1.checkout.id,
        returnCondition: 'good',
      }),
      'PROJECT_EQUIPMENT_CHECKOUT_LOCKED',
    );

    // Non-manager viewer and regularMember see custody data on returned checkout,
    // while rental cost fields (dailyRentalRate, rentalTotal, expenseId, rentalTotalsByCurrency) are strictly redacted.
    const viewerCheckoutDetail = zProjectEquipmentCheckoutDetail.parse(
      await query<ProjectEquipmentCheckoutDetail>(
        orgId,
        viewer.userId,
        'projects.equipment_checkout.get',
        { projectId: projectA.projectId, checkoutId: checkout1.checkout.id },
      ),
    );
    expect(viewerCheckoutDetail.checkout.status).toBe('returned');
    expect(viewerCheckoutDetail.checkout.dailyRentalRate).toBeNull();
    expect(viewerCheckoutDetail.checkout.rentalTotal).toBeNull();
    expect(viewerCheckoutDetail.checkout.expenseId).toBeNull();

    const memberProjectSummary = zProjectEquipmentCheckoutSummaryResult.parse(
      await query<ProjectEquipmentCheckoutSummaryResult>(
        orgId,
        regularMember.userId,
        'projects.equipment_checkout.summary',
        { projectId: projectA.projectId },
      ),
    );
    expect(memberProjectSummary.summary.returnedCount).toBe(1);
    expect(memberProjectSummary.summary.rentalTotalsByCurrency).toEqual([]);

    const memberAssetCostsCheck = zProjectEquipmentAssetDetail.parse(
      await query<ProjectEquipmentAssetDetail>(
        orgId,
        regularMember.userId,
        'projects.equipment_asset.get',
        { assetId: drillCreated.asset.id },
      ),
    );
    expect(memberAssetCostsCheck.asset.dailyRentalRate).toBeNull();
    expect(memberAssetCostsCheck.recentCheckouts[0]!.dailyRentalRate).toBeNull();
    expect(memberAssetCostsCheck.recentCheckouts[0]!.rentalTotal).toBeNull();
    expect(memberAssetCostsCheck.recentCheckouts[0]!.expenseId).toBeNull();

    // Asset with checkout history cannot be deleted (must retire instead).
    await expectErrorCode(
      exec(orgId, owner.userId, 'projects.equipment_asset.delete', {
        assetId: drillCreated.asset.id,
      }),
      'PROJECT_EQUIPMENT_ASSET_HAS_CHECKOUTS',
    );

    // Unused asset with no checkout history CAN be deleted.
    const unusedDeleted = zProjectEquipmentAssetDeleteResult.parse(
      await exec<ProjectEquipmentAssetDeleteResult>(
        orgId,
        owner.userId,
        'projects.equipment_asset.delete',
        { assetId: unusedAsset.asset.id },
      ),
    );
    expect(unusedDeleted.deleted).toBe(true);

    // -----------------------------------------------------------------------
    // 5. Currency Mismatch Expense Guard, Lost/Damaged Auto-Maintenance & Cancel
    // -----------------------------------------------------------------------
    // Checkout USD camera onto VND project A: recordExpense: true must fail with currency mismatch.
    const camCheckout = zProjectEquipmentCheckoutMutateResult.parse(
      await exec<ProjectEquipmentCheckoutMutateResult>(
        orgId,
        pmMember.userId,
        'projects.equipment_checkout.create',
        {
          projectId: projectA.projectId,
          assetId: cameraCreated.asset.id,
          checkedOutAt: '2026-12-06T08:00:00.000Z',
        },
      ),
    );
    await expectErrorCode(
      exec(orgId, pmMember.userId, 'projects.equipment_checkout.return', {
        projectId: projectA.projectId,
        checkoutId: camCheckout.checkout.id,
        returnedAt: '2026-12-08T08:00:00.000Z',
        returnCondition: 'good',
        recordExpense: true,
      }),
      'PROJECT_EQUIPMENT_EXPENSE_CURRENCY_MISMATCH',
    );

    // Cancel camCheckout restores camera to available and blocks future photo uploads.
    const camCancelled = zProjectEquipmentCheckoutMutateResult.parse(
      await exec<ProjectEquipmentCheckoutMutateResult>(
        orgId,
        pmMember.userId,
        'projects.equipment_checkout.cancel',
        {
          projectId: projectA.projectId,
          checkoutId: camCheckout.checkout.id,
          reason: 'Doi lich quay',
        },
      ),
    );
    expect(camCancelled.checkout.status).toBe('cancelled');
    expect(camCancelled.asset.status).toBe('available');

    await expectErrorCode(
      exec(orgId, pmMember.userId, 'projects.equipment_photo.attach', {
        projectId: projectA.projectId,
        checkoutId: camCheckout.checkout.id,
        photoId: randomUUID(),
        kind: 'checkout',
        storageKey: `projects/${orgId}/${randomUUID()}`,
        filename: 'blocked.png',
        mimeType: 'image/png',
        byteSize: 100,
        sha256: photo1Sha,
      }),
      'INVALID',
    );
    const blockedPhotoId = randomUUID();
    await expectErrorCode(
      exec(orgId, pmMember.userId, 'projects.equipment_photo.attach', {
        projectId: projectA.projectId,
        checkoutId: camCheckout.checkout.id,
        photoId: blockedPhotoId,
        kind: 'checkout',
        storageKey: `projects/${orgId}/${blockedPhotoId}`,
        filename: 'blocked.png',
        mimeType: 'image/png',
        byteSize: 100,
        sha256: photo1Sha,
      }),
      'PROJECT_EQUIPMENT_CHECKOUT_LOCKED',
    );

    // Lost/damaged return on USD Project B with 2dp USD math auto-sets asset to maintenance.
    const camCheckoutB = zProjectEquipmentCheckoutMutateResult.parse(
      await exec<ProjectEquipmentCheckoutMutateResult>(
        orgId,
        owner.userId,
        'projects.equipment_checkout.create',
        {
          projectId: projectB.projectId,
          assetId: cameraCreated.asset.id,
          checkedOutAt: '2026-12-10T08:00:00.000Z',
        },
      ),
    );
    const camDamaged = zProjectEquipmentCheckoutMutateResult.parse(
      await exec<ProjectEquipmentCheckoutMutateResult>(
        orgId,
        owner.userId,
        'projects.equipment_checkout.return',
        {
          projectId: projectB.projectId,
          checkoutId: camCheckoutB.checkout.id,
          outcome: 'lost_damaged',
          returnedAt: '2026-12-13T08:00:00.000Z',
          returnCondition: 'damaged',
          returnNote: 'Vo kinh bao ve ong kinh',
          recordExpense: true,
        },
      ),
    );
    expect(camDamaged.checkout.status).toBe('lost_damaged');
    expect(camDamaged.checkout.rentalDays).toBe(3);
    expect(camDamaged.checkout.rentalTotal).toBe('76.50');
    expect(camDamaged.asset.status).toBe('maintenance');
    expect(camDamaged.expenseId).toBeTruthy();

    // -----------------------------------------------------------------------
    // 6. Private Project Isolation & Cross-Org Isolation
    // -----------------------------------------------------------------------
    const privCheckout = zProjectEquipmentCheckoutMutateResult.parse(
      await exec<ProjectEquipmentCheckoutMutateResult>(
        orgId,
        owner.userId,
        'projects.equipment_checkout.create',
        {
          projectId: privateProject.projectId,
          assetId: drillCreated.asset.id,
          custodianName: 'Bi mat noi bo',
        },
      ),
    );
    const privPhotoId = randomUUID();
    const privPhotoKey = `projects/${orgId}/${privPhotoId}`;
    await exec(orgId, owner.userId, 'projects.equipment_photo.attach', {
      projectId: privateProject.projectId,
      checkoutId: privCheckout.checkout.id,
      photoId: privPhotoId,
      kind: 'checkout',
      storageKey: privPhotoKey,
      filename: 'secret.png',
      mimeType: 'image/png',
      byteSize: 512,
      sha256: photo1Sha,
    });

    // Non-member (regularMember) cannot read private checkout or private photo,
    // and org-wide asset catalog hides activeCheckout details while preserving status='checked_out'.
    await expectErrorCode(
      query(orgId, regularMember.userId, 'projects.equipment_checkout.get', {
        projectId: privateProject.projectId,
        checkoutId: privCheckout.checkout.id,
      }),
      'PROJECT_NOT_FOUND',
    );
    await expectErrorCode(
      query(orgId, regularMember.userId, 'projects.equipment_photo.download_meta', {
        photoId: privPhotoId,
      }),
      'PROJECT_EQUIPMENT_PHOTO_NOT_FOUND',
    );

    const memberAssetDetail = zProjectEquipmentAssetDetail.parse(
      await query<ProjectEquipmentAssetDetail>(
        orgId,
        regularMember.userId,
        'projects.equipment_asset.get',
        { assetId: drillCreated.asset.id },
      ),
    );
    expect(memberAssetDetail.asset.status).toBe('checked_out');
    expect(memberAssetDetail.asset.activeCheckout).toBeNull();
    expect(memberAssetDetail.recentCheckouts.some((c) => c.id === privCheckout.checkout.id)).toBe(
      false,
    );

    const memberOrgCheckoutList = zProjectEquipmentCheckoutListResult.parse(
      await query<ProjectEquipmentCheckoutListResult>(
        orgId,
        regularMember.userId,
        'projects.equipment_checkout.list',
        {},
      ),
    );
    expect(memberOrgCheckoutList.items.some((c) => c.id === privCheckout.checkout.id)).toBe(false);

    // Cross-org outsider sees zero Org A assets or checkouts.
    const outsiderSummary = zProjectEquipmentCheckoutSummaryResult.parse(
      await query<ProjectEquipmentCheckoutSummaryResult>(
        otherOrgId,
        outsider.userId,
        'projects.equipment_checkout.summary',
        {},
      ),
    );
    expect(outsiderSummary.summary.totalAssets).toBe(0);
    expect(outsiderSummary.summary.activeCheckouts).toBe(0);

    // -----------------------------------------------------------------------
    // 7. PDPL Personal-Data Erasure
    // -----------------------------------------------------------------------
    const eraseRes = await rt.execute<{
      erased: Array<{ column: string; rows: number }>;
      kept: Array<{ column: string; rows: number; reason: string }>;
    }>(
      'kernel.personal_data.erase',
      { value: 'tech.lead@example.com' },
      { actor: asMfa(owner.userId), orgId, idempotencyKey: randomUUID() },
    );
    expect(
      eraseRes.erased.some(
        (e) => e.column === 'ludy_projects.project_equipment_assets.notes' && e.rows >= 1,
      ),
    ).toBe(true);
    expect(
      eraseRes.erased.some(
        (e) =>
          e.column === 'ludy_projects.project_equipment_checkouts.custodian_name' && e.rows >= 1,
      ),
    ).toBe(true);
    expect(
      eraseRes.erased.some(
        (e) => e.column === 'ludy_projects.project_equipment_photos.caption' && e.rows >= 1,
      ),
    ).toBe(true);

    const assetAfterErase = zProjectEquipmentAssetDetail.parse(
      await query<ProjectEquipmentAssetDetail>(orgId, owner.userId, 'projects.equipment_asset.get', {
        assetId: drillCreated.asset.id,
      }),
    );
    expect(assetAfterErase.asset.notes).not.toContain('tech.lead@example.com');

    const checkoutAfterErase = zProjectEquipmentCheckoutDetail.parse(
      await query<ProjectEquipmentCheckoutDetail>(
        orgId,
        owner.userId,
        'projects.equipment_checkout.get',
        { projectId: projectA.projectId, checkoutId: checkout1.checkout.id },
      ),
    );
    expect(checkoutAfterErase.checkout.custodianName).not.toContain('tech.lead@example.com');
    expect(checkoutAfterErase.checkout.checkoutNote).not.toContain('tech.lead@example.com');
    expect(checkoutAfterErase.checkout.returnNote).not.toContain('tech.lead@example.com');
    expect(checkoutAfterErase.photos[0]!.caption).not.toContain('tech.lead@example.com');
    expect(checkoutAfterErase.photos[0]!.filename).not.toContain('tech.lead@example.com');

    // -----------------------------------------------------------------------
    // 8. Archived Project Guard
    // -----------------------------------------------------------------------
    await exec(orgId, owner.userId, 'projects.project.archive', { projectId: projectA.projectId });
    await expectErrorCode(
      exec(orgId, owner.userId, 'projects.equipment_checkout.create', {
        projectId: projectA.projectId,
        assetId: cameraCreated.asset.id,
      }),
      'PROJECT_ARCHIVED',
    );

    // -----------------------------------------------------------------------
    // 9. org_purge deletes ALL 3 tables in child-before-parent order & collects photo blob_keys
    // -----------------------------------------------------------------------
    const dayMs = 24 * 60 * 60 * 1000;
    await withAdmin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1`, [orgId]);
      await c.query('COMMIT');

      for (const [command, actorType, actorId, daysAgo, detail] of [
        ['kernel.org.offboard', 'user', owner.userId, 40, {}],
        ['kernel.org.export.record', 'system', null, 35, { format: 'crove.org-export.v2' }],
      ] as const) {
        await c.query(
          `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
           VALUES ($1, $2, $3, $4, $5, $6, 'ok', $7, $8)`,
          [
            orgId,
            new Date(Date.now() - daysAgo * dayMs),
            actorType,
            actorId,
            command,
            randomUUID(),
            '0'.repeat(64),
            JSON.stringify(detail),
          ],
        );
      }
    });

    const purgeResult = await workerRt.execute<{
      outcome: string;
      counts: { deleted?: Record<string, number> };
      blobKeys: string[];
    }>(
      'kernel.org.purge',
      { minDays: 30 },
      { actor: { type: 'system', component: 'operator' }, orgId, idempotencyKey: randomUUID() },
    );

    expect(purgeResult.outcome).toBe('ok');
    expect(purgeResult.counts.deleted?.['ludy_projects.project_equipment_photos']).toBeGreaterThanOrEqual(2);
    expect(purgeResult.counts.deleted?.['ludy_projects.project_equipment_checkouts']).toBeGreaterThanOrEqual(4);
    expect(purgeResult.counts.deleted?.['ludy_projects.project_equipment_assets']).toBeGreaterThanOrEqual(2);
    expect(purgeResult.blobKeys).toContain(photo1Key);
    expect(purgeResult.blobKeys).toContain(privPhotoKey);

    const remaining = await withAdmin((c) =>
      c.query<{ assets: string; checkouts: string; photos: string }>(
        `SELECT
           (SELECT count(*)::text FROM ludy_projects.project_equipment_assets WHERE org_id = $1) AS assets,
           (SELECT count(*)::text FROM ludy_projects.project_equipment_checkouts WHERE org_id = $1) AS checkouts,
           (SELECT count(*)::text FROM ludy_projects.project_equipment_photos WHERE org_id = $1) AS photos`,
        [orgId],
      ),
    );
    expect(remaining.rows[0]).toEqual({ assets: '0', checkouts: '0', photos: '0' });
  }, 120_000);
});
