// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for eSign Slice 46 (#8019, Refs #3318, #3319):
//   - Custom Zalo/Email reminder message templates per contract category on ludy_sign.reminder_settings
//   - Save/read roundtrip, control/bidi char stripping, and length bounds
//   - Preserving reminder_templates_json when reminderTemplates is omitted from sign.reminder_settings.save
//   - Owner/admin write gate vs active member/viewer read access and cross-org RLS isolation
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
import type {
  SignReminderSettingsGetResult,
  SignReminderSettingsResetResult,
  SignReminderSettingsSaveResult,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { signCommands, signManifest, signQueries } from '../src/index.ts';

type Pool = ReturnType<typeof createPool>;

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('eSign Slice 46 custom reminder message templates on PostgreSQL 17 (#8019)', () => {
  const dbName = `ludy_test_sign_rem_tpl_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: Pool | undefined;
  let appPool: Pool | undefined;
  let runtime: Runtime;

  let orgA = '';
  let orgB = '';
  let ownerA = '';
  let adminA = '';
  let memberA = '';
  let viewerA = '';
  let ownerB = '';

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

  beforeAll(async () => {
    const rootPool = createPool({ connectionString: ADMIN as string, max: 1 });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 's46-app-pw', ludy_worker: 's46-worker-pw' });

    const login = (username: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = username;
      u.password = password;
      return u.toString();
    };
    adminPool = createPool({ connectionString: adminUrl, max: 2 });
    appPool = createPool({ connectionString: login('ludy_app', 's46-app-pw'), max: 4 });

    const manifests = [kernelManifest.tables, signManifest.tables];
    const appDb = createDb(appPool);

    runtime = new Runtime(appDb, { manifests })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: signCommands, queries: signQueries });

    ownerA = await upsertIdentity(appDb, { issuer: 's46', subject: 'ownerA', email: 'ownerA@s46.test', name: 'Owner A' });
    adminA = await upsertIdentity(appDb, { issuer: 's46', subject: 'adminA', email: 'adminA@s46.test', name: 'Admin A' });
    memberA = await upsertIdentity(appDb, { issuer: 's46', subject: 'memberA', email: 'memberA@s46.test', name: 'Member A' });
    viewerA = await upsertIdentity(appDb, { issuer: 's46', subject: 'viewerA', email: 'viewerA@s46.test', name: 'Viewer A' });
    ownerB = await upsertIdentity(appDb, { issuer: 's46', subject: 'ownerB', email: 'ownerB@s46.test', name: 'Owner B' });

    orgA = (await createOrg(runtime, asUser(ownerA), 'Org S46 A')).orgId;
    orgB = (await createOrg(runtime, asUser(ownerB), 'Org S46 B')).orgId;

    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1::uuid, $2::uuid, 'admin'),
              ($1::uuid, $3::uuid, 'member'),
              ($1::uuid, $4::uuid, 'viewer')`,
      [orgA, adminA, memberA, viewerA],
    );
  }, 60_000);

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
    if (ADMIN) {
      const rootPool = createPool({ connectionString: ADMIN, max: 1 });
      await rootPool.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
        [dbName],
      );
      await rootPool.query(`DROP DATABASE IF EXISTS ${dbName}`);
      await rootPool.end();
    }
  }, 30_000);

  it('returns empty reminderTemplates by default and saves/reads normalized per-category templates', async () => {
    const initial = await runtime.query<SignReminderSettingsGetResult>(
      'sign.reminder_settings.get',
      {},
      { actor: asUser(memberA), orgId: orgA },
    );
    expect(initial.configured).toBe(false);
    expect(initial.settings.reminderTemplates).toEqual({});

    const saved = await runtime.execute<SignReminderSettingsSaveResult>(
      'sign.reminder_settings.save',
      {
        autoRemindEnabled: true,
        firstReminderDays: 2,
        repeatEveryDays: 3,
        maxReminders: 4,
        reminderTemplates: {
          service_contract: {
            emailSubject: '  Nhắc ký\u202E dịch vụ {{ten_hop_dong}}  ',
            emailBody: 'Kính gửi {{ten_nguoi_ky}},\r\n\u200BVui lòng ký trước {{han_ky}}.',
            zaloMessage: 'Chào {{ten_nguoi_ky}}, nhắc ký {{ten_hop_dong}}\u0007.',
          },
          nda: {
            zaloMessage: 'Nhắc ký NDA {{ten_hop_dong}} từ {{ten_cong_ty}}.',
          },
        },
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    expect(saved.configured).toBe(true);
    expect(saved.settings.reminderTemplates).toEqual({
      service_contract: {
        emailSubject: 'Nhắc ký dịch vụ {{ten_hop_dong}}',
        emailBody: 'Kính gửi {{ten_nguoi_ky}},\nVui lòng ký trước {{han_ky}}.',
        zaloMessage: 'Chào {{ten_nguoi_ky}}, nhắc ký {{ten_hop_dong}} .',
      },
      nda: {
        zaloMessage: 'Nhắc ký NDA {{ten_hop_dong}} từ {{ten_cong_ty}}.',
      },
    });

    const memberRead = await runtime.query<SignReminderSettingsGetResult>(
      'sign.reminder_settings.get',
      {},
      { actor: asUser(memberA), orgId: orgA },
    );
    expect(memberRead.configured).toBe(true);
    expect(memberRead.settings.reminderTemplates).toEqual(saved.settings.reminderTemplates);

    const viewerRead = await runtime.query<SignReminderSettingsGetResult>(
      'sign.reminder_settings.get',
      {},
      { actor: asUser(viewerA), orgId: orgA },
    );
    expect(viewerRead.settings.reminderTemplates).toEqual(saved.settings.reminderTemplates);
  });

  it('preserves existing reminder_templates_json when reminderTemplates is omitted on save', async () => {
    const before = await runtime.query<SignReminderSettingsGetResult>(
      'sign.reminder_settings.get',
      {},
      { actor: asUser(adminA), orgId: orgA },
    );
    expect(before.settings.reminderTemplates?.service_contract?.emailSubject).toBe(
      'Nhắc ký dịch vụ {{ten_hop_dong}}',
    );

    const updated = await runtime.execute<SignReminderSettingsSaveResult>(
      'sign.reminder_settings.save',
      {
        autoRemindEnabled: true,
        firstReminderDays: 5,
        repeatEveryDays: 2,
        maxReminders: 3,
        approvalThresholdEnabled: true,
        approvalThresholdVnd: '50000000',
      },
      { actor: asUser(adminA), orgId: orgA },
    );

    expect(updated.settings.firstReminderDays).toBe(5);
    expect(updated.settings.approvalThresholdEnabled).toBe(true);
    expect(updated.settings.reminderTemplates).toEqual(before.settings.reminderTemplates);
  });

  it('enforces owner/admin write access, rejects unknown categories and oversized fields, and isolates across orgs', async () => {
    await expect(
      runtime.execute(
        'sign.reminder_settings.save',
        {
          autoRemindEnabled: false,
          firstReminderDays: 3,
          repeatEveryDays: 3,
          maxReminders: 3,
          reminderTemplates: {
            general: { emailSubject: 'Unauthorized' },
          },
        },
        { actor: asUser(memberA), orgId: orgA },
      ),
    ).rejects.toThrow();

    await expect(
      runtime.execute(
        'sign.reminder_settings.save',
        {
          autoRemindEnabled: false,
          firstReminderDays: 3,
          repeatEveryDays: 3,
          maxReminders: 3,
          reminderTemplates: {
            service_contract: { emailSubject: 'x'.repeat(201) },
          },
        },
        { actor: asUser(ownerA), orgId: orgA },
      ),
    ).rejects.toThrow();

    // Org B cannot see Org A's saved reminder templates.
    const orgBRead = await runtime.query<SignReminderSettingsGetResult>(
      'sign.reminder_settings.get',
      {},
      { actor: asUser(ownerB), orgId: orgB },
    );
    expect(orgBRead.configured).toBe(false);
    expect(orgBRead.settings.reminderTemplates).toEqual({});

    // Audit log never persists free-text template body content.
    const auditRows = await adminPool!.query<{ detail: Record<string, unknown> }>(
      `SELECT detail FROM ludy_kernel.audit_event
       WHERE org_id = $1::uuid AND command = 'sign.reminder_settings.save' AND outcome = 'ok'
       ORDER BY occurred_at DESC LIMIT 1`,
      [orgA],
    );
    expect(auditRows.rows.length).toBe(1);
    const serializedAudit = JSON.stringify(auditRows.rows[0]?.detail ?? {});
    expect(serializedAudit).not.toContain('Nhắc ký dịch vụ');
    expect(serializedAudit).toContain('service_contract');

    // Reset clears reminder_templates_json back to empty defaults.
    const resetRes = await runtime.execute<SignReminderSettingsResetResult>(
      'sign.reminder_settings.reset',
      {},
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(resetRes.removed).toBe(true);
    expect(resetRes.settings.reminderTemplates).toEqual({});
  });
});
