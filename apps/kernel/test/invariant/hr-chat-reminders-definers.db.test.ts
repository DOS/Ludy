// SPDX-License-Identifier: AGPL-3.0-only
// DB invariants for HR chat reminders cron worker definers and sweep command (#7267):
//   - ludy_hr.chat_reminders_due_orgs(integer, uuid)
//   - ludy_hr.chat_reminders_snapshot(date)
//   - ludy_hr.chat_delivery_enqueue_batch(jsonb)
// Part of the invariant suite: imports only package code under test and ./fixtures/.
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime } from '@ludy/kernel-runtime';
import { hrCommands, hrQueries } from '@ludy/mod-hr';
import {
  auditRoleFunctionExecute,
  createDbClient,
  createDbPool,
  createRawPool,
  resolveDbIdentifiers,
  setActiveRolePasswords,
  type DbIdentifiers,
} from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));

const DUE_ORGS = 'ludy_hr.chat_reminders_due_orgs(integer,uuid)';
const SNAPSHOT = 'ludy_hr.chat_reminders_snapshot(date)';
const ENQUEUE_BATCH = 'ludy_hr.chat_delivery_enqueue_batch(jsonb)';
const DELIVERY_CTX = 'ludy_hr.chat_delivery_context(uuid)';
const DEFINERS = [DUE_ORGS, SNAPSHOT, ENQUEUE_BATCH, DELIVERY_CTX] as const;
const SEARCH_PATH = 'search_path=pg_catalog, pg_temp';
const SYSTEM_ACTOR = { type: 'system' as const, component: 'hr.chat.reminders_sweep' };

describe.skipIf(!ADMIN)(
  'HR chat reminders cron definers: search_path, worker-only EXECUTE, and sweep guards (#7267)',
  () => {
    const dbName = `ludy_test_hr_rem_inv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
    let adminUrl = '';
    let dbIds: DbIdentifiers;
    let adminClient: pg.Client;
    let appRawPool: pg.Pool;
    let appPool: pg.Pool;
    let workerPool: pg.Pool;
    let runtime: Runtime;
    let worker: Runtime;
    let orgId = '';
    const users: Record<string, string> = {};

    const asUser = (who: string) => ({
      type: 'user' as const,
      userId: users[who]!,
      aal: 'aal1' as const,
    });

    beforeAll(async () => {
      const root = new pg.Client({ connectionString: ADMIN });
      await root.connect();
      await root.query(`CREATE DATABASE ${dbName}`);
      await root.end();

      const dbBase = new URL(ADMIN as string);
      dbBase.pathname = `/${dbName}`;
      adminUrl = dbBase.toString();
      await migrate({ adminUrl, dir: MIGRATIONS });
      dbIds = await resolveDbIdentifiers(adminUrl);
      await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);

      const appUrl = new URL(adminUrl);
      appUrl.username = dbIds.roleName('ludy_app');
      appUrl.password = 'test-app-pw';

      const workerUrl = new URL(adminUrl);
      workerUrl.username = dbIds.roleName('ludy_worker');
      workerUrl.password = 'test-worker-pw';

      adminClient = createDbClient({ connectionString: adminUrl }, dbIds);
      await adminClient.connect();
      appRawPool = createRawPool({ connectionString: appUrl.toString(), max: 2 }, dbIds);
      appPool = createDbPool({ connectionString: appUrl.toString(), max: 4 }, dbIds);
      workerPool = createDbPool({ connectionString: workerUrl.toString(), max: 4 }, dbIds);

      const defs = {
        commands: [...kernelCommands, ...hrCommands],
        queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries],
      };
      runtime = new Runtime(createDb(appPool), { manifests: TEST_MANIFESTS }).register(defs);
      worker = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register(defs);

      const appDb = createDb(appPool);
      for (const key of ['owner', 'admin', 'member']) {
        users[key] = await upsertIdentity(appDb, {
          issuer: 'hr-rem-inv',
          subject: key,
          email: `${key}@hr-rem-inv.test`,
          name: `User ${key}`,
        });
      }

      const created = await createOrg(runtime, asUser('owner'), 'Cong ty HR Inv');
      orgId = created.orgId;
      await adminClient.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'admin'), ($1, $3, 'member')`,
        [orgId, users.admin, users.member],
      );
    }, 300_000);

    afterAll(async () => {
      await appRawPool?.end().catch(() => undefined);
      await appPool?.end().catch(() => undefined);
      await workerPool?.end().catch(() => undefined);
      await adminClient?.end().catch(() => undefined);
      if (!ADMIN) return;
      const root = new pg.Client({ connectionString: ADMIN });
      await root.connect();
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await root.end();
    });

    it('pins SECURITY DEFINER and search_path = pg_catalog, pg_temp on all 4 functions', async () => {
      for (const signature of DEFINERS) {
        const { rows } = await adminClient.query<{ secdef: boolean; config: string[] | null }>(
          `SELECT p.prosecdef AS secdef, p.proconfig AS config
             FROM pg_catalog.pg_proc p
            WHERE p.oid = pg_catalog.to_regprocedure($1::text)::oid`,
          [signature],
        );
        expect(rows, `${signature} exists`).toHaveLength(1);
        expect(rows[0]?.secdef, `${signature} is SECURITY DEFINER`).toBe(true);
        expect(rows[0]?.config ?? [], `${signature} pins search_path`).toContain(SEARCH_PATH);
      }
    });

    it('grants EXECUTE to ludy_worker alone and denies PUBLIC, ludy_app, ludy_tenant, ludy_definer_tenant, ludy_prober', async () => {
      const checkedRoles = ['ludy_worker', 'ludy_app', 'ludy_tenant', 'ludy_definer_tenant', 'ludy_prober', 'public'];
      for (const signature of DEFINERS) {
        const { rows: matrix } = await adminClient.query<{ role: string; can: boolean }>(
          `SELECT r AS role, pg_catalog.has_function_privilege(r, $1::regprocedure, 'EXECUTE') AS can
             FROM pg_catalog.unnest($2::text[]) r`,
          [signature, checkedRoles],
        );
        const granted = matrix.filter((row) => row.can).map((row) => row.role);
        expect(granted, `${signature} granted to worker only`).toEqual(['ludy_worker']);

        const audit = await auditRoleFunctionExecute(adminClient, dbIds, signature, ['crove_worker'], 'non_system');
        expect(audit.rows.some((r) => r.rolname === audit.activeAllowed[0] && r.ok), `worker can execute ${signature}`).toBe(true);
        expect(audit.rows.filter((r) => r.ok !== r.expected), `${signature} role EXECUTE matrix mismatch`).toEqual([]);
      }

      await expect(appRawPool.query('SELECT * FROM ludy_hr.chat_reminders_due_orgs(10, NULL)')).rejects.toMatchObject({
        code: '42501',
      });
      await expect(appRawPool.query("SELECT ludy_hr.chat_reminders_snapshot('2026-12-07'::date)")).rejects.toMatchObject({
        code: '42501',
      });
      await expect(appRawPool.query("SELECT * FROM ludy_hr.chat_delivery_enqueue_batch('[]'::jsonb)")).rejects.toMatchObject({
        code: '42501',
      });
      await expect(
        appRawPool.query("SELECT * FROM ludy_hr.chat_delivery_context('00000000-0000-0000-0000-000000000000'::uuid)"),
      ).rejects.toMatchObject({
        code: '42501',
      });

      // Worker role calls without system context must fail closed with NO_CONTEXT (42501).
      await expect(workerPool.query("SELECT ludy_hr.chat_reminders_snapshot('2026-12-07'::date)")).rejects.toMatchObject({
        code: '42501',
        message: 'NO_CONTEXT',
      });
      await expect(workerPool.query("SELECT * FROM ludy_hr.chat_delivery_enqueue_batch('[]'::jsonb)")).rejects.toMatchObject({
        code: '42501',
        message: 'NO_CONTEXT',
      });
      await expect(
        workerPool.query("SELECT * FROM ludy_hr.chat_delivery_context('00000000-0000-0000-0000-000000000000'::uuid)"),
      ).rejects.toMatchObject({
        code: '42501',
        message: 'NO_CONTEXT',
      });
    });

    it('rejects attendance_reminder with NULL recipient_user_id in chat_delivery_enqueue_batch (22023)', async () => {
      const chRes = await adminClient.query<{ id: string }>(
        `INSERT INTO ludy_hr.chat_channel (org_id, kind, label, enabled, saved_by)
         VALUES ($1, 'telegram', 'Inv Recip Check', true, $2)
         RETURNING id`,
        [orgId, users.owner],
      );
      const channelId = chRes.rows[0]!.id;
      const wc = await workerPool.connect();
      try {
        await wc.query('BEGIN');
        await wc.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [orgId]);
        await expect(
          wc.query('SELECT * FROM ludy_hr.chat_delivery_enqueue_batch($1::jsonb)', [
            JSON.stringify([
              {
                channel_id: channelId,
                recipient_user_id: null,
                kind: 'attendance_reminder',
                dedupe_key: 'att:2026-12-07:null-recipient-check',
                deep_link_path: '/hr/my?tab=checkin',
                summary_meta: {
                  event: 'attendance_reminder',
                  date: '2026-12-07',
                  kind: 'in',
                  title: 'Ludy HR: Test',
                },
              },
            ]),
          ]),
        ).rejects.toMatchObject({ code: '22023', message: 'HR_CHAT_RECIPIENT_REQUIRED' });
      } finally {
        await wc.query('ROLLBACK').catch(() => undefined);
        wc.release();
        await adminClient.query('DELETE FROM ludy_hr.chat_channel WHERE org_id = $1', [orgId]);
      }
    });

    it('marks recipient_consented = false in chat_delivery_context when demoted to viewer, out of le_scope, or user_account.disabled_at IS NOT NULL (#7267)', async () => {
      const leRes = await adminClient.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 LIMIT 1`,
        [orgId],
      );
      const leId = leRes.rows[0]!.id;
      const empRes = await adminClient.query<{ id: string }>(
        `INSERT INTO ludy_hr.payroll_employee (org_id, legal_entity_id, user_id, display_name, status)
         VALUES ($1, $2, $3, 'Inv Active Member', 'active')
         RETURNING id`,
        [orgId, leId, users.member],
      );
      const empId = empRes.rows[0]!.id;
      const chRes = await adminClient.query<{ id: string }>(
        `INSERT INTO ludy_hr.chat_channel (org_id, kind, label, enabled, saved_by)
         VALUES ($1, 'telegram', 'Inv Context Check', true, $2)
         RETURNING id`,
        [orgId, users.owner],
      );
      const channelId = chRes.rows[0]!.id;
      await adminClient.query(
        `INSERT INTO ludy_hr.member_chat_link
           (org_id, user_id, channel_id, kind, external_chat_id, consent_given_at)
         VALUES ($1, $2, $3, 'telegram', '999000111', now())`,
        [orgId, users.member, channelId],
      );
      const delRes = await adminClient.query<{ id: string }>(
        `INSERT INTO ludy_hr.chat_delivery
           (org_id, channel_id, recipient_user_id, kind, dedupe_key, deep_link_path, summary_meta, status)
         VALUES ($1, $2, $3, 'attendance_reminder', 'att:inv:disabled-check', '/hr/my?tab=checkin',
                 '{"event":"attendance_reminder","date":"2026-12-07","kind":"in","title":"Test"}'::jsonb, 'queued')
         RETURNING id`,
        [orgId, channelId, users.member],
      );
      const deliveryId = delRes.rows[0]!.id;

      const readCtx = async () => {
        const wc = await workerPool.connect();
        try {
          await wc.query('BEGIN');
          await wc.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [orgId]);
          const res = await wc.query<{ recipient_consented: boolean }>(
            'SELECT recipient_consented FROM ludy_hr.chat_delivery_context($1::uuid)',
            [deliveryId],
          );
          await wc.query('COMMIT');
          return res.rows[0]?.recipient_consented;
        } finally {
          await wc.query('ROLLBACK').catch(() => undefined);
          wc.release();
        }
      };

      let leBId: string | null = null;
      try {
        expect(await readCtx()).toBe(true);
        await adminClient.query(
          `UPDATE ludy_kernel.tenant_member SET role = 'viewer' WHERE org_id = $1 AND user_id = $2`,
          [orgId, users.member],
        );
        expect(await readCtx()).toBe(false);
        await adminClient.query(
          `UPDATE ludy_kernel.tenant_member SET role = 'member' WHERE org_id = $1 AND user_id = $2`,
          [orgId, users.member],
        );
        expect(await readCtx()).toBe(true);

        const leBRes = await adminClient.query<{ id: string }>(
          `INSERT INTO ludy_kernel.legal_entity (org_id, name, created_by)
           VALUES ($1, 'Inv LE B', $2)
           RETURNING id`,
          [orgId, users.owner],
        );
        leBId = leBRes.rows[0]!.id;
        await adminClient.query(
          `INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by)
           VALUES ($1, $2, 'external_accountant', $3, $4)`,
          [orgId, users.member, leBId, users.owner],
        );
        expect(await readCtx()).toBe(false);
        await adminClient.query('DELETE FROM ludy_kernel.role_assignment WHERE org_id = $1', [orgId]);
        expect(await readCtx()).toBe(true);

        await adminClient.query(`UPDATE ludy_kernel.user_account SET disabled_at = now() WHERE id = $1`, [
          users.member,
        ]);
        expect(await readCtx()).toBe(false);
      } finally {
        await adminClient.query('DELETE FROM ludy_kernel.role_assignment WHERE org_id = $1', [orgId]);
        if (leBId) {
          await adminClient.query('DELETE FROM ludy_kernel.legal_entity WHERE org_id = $1 AND id = $2', [
            orgId,
            leBId,
          ]);
        }
        await adminClient.query(
          `UPDATE ludy_kernel.tenant_member SET role = 'member' WHERE org_id = $1 AND user_id = $2`,
          [orgId, users.member],
        );
        await adminClient.query(`UPDATE ludy_kernel.user_account SET disabled_at = NULL WHERE id = $1`, [
          users.member,
        ]);
        await adminClient.query('DELETE FROM ludy_hr.chat_channel WHERE org_id = $1', [orgId]);
        await adminClient.query('DELETE FROM ludy_hr.payroll_employee WHERE org_id = $1 AND id = $2', [
          orgId,
          empId,
        ]);
      }
    });

    it('rejects hr.chat.reminders_sweep for owner, admin, and member users (403 FORBIDDEN)', async () => {
      for (const who of ['owner', 'admin', 'member']) {
        await expect(
          runtime.execute('hr.chat.reminders_sweep', {}, { actor: asUser(who), orgId }),
        ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
      }
    });

    it('excludes orgs with hr in apps_off from due_orgs and rejects hr.chat.reminders_sweep with MODULE_OFF (404)', async () => {
      await adminClient.query(
        `INSERT INTO ludy_hr.chat_channel (org_id, kind, label, enabled, saved_by)
         VALUES ($1, 'telegram', 'Inv Bot', true, $2)`,
        [orgId, users.owner],
      );

      try {
        const dueBefore = await workerPool.query<{ org_id: string }>(
          'SELECT org_id FROM ludy_hr.chat_reminders_due_orgs(200, NULL) ORDER BY org_id ASC',
        );
        expect(dueBefore.rows.map((r) => r.org_id)).toContain(orgId);

        await adminClient.query(
          `UPDATE ludy_kernel.tenant SET apps_off = ARRAY['hr'], apps_version = apps_version + 1 WHERE org_id = $1`,
          [orgId],
        );

        const dueAfter = await workerPool.query<{ org_id: string }>(
          'SELECT org_id FROM ludy_hr.chat_reminders_due_orgs(200, NULL) ORDER BY org_id ASC',
        );
        expect(dueAfter.rows.map((r) => r.org_id)).not.toContain(orgId);

        await expect(
          worker.execute(
            'hr.chat.reminders_sweep',
            { atIso: '2026-12-07T09:30:00+07:00' },
            { actor: SYSTEM_ACTOR, orgId },
          ),
        ).rejects.toMatchObject({ code: 'MODULE_OFF', status: 404 });
      } finally {
        await adminClient.query(
          `UPDATE ludy_kernel.tenant SET apps_off = ARRAY[]::text[], apps_version = apps_version + 1 WHERE org_id = $1`,
          [orgId],
        );
        await adminClient.query('DELETE FROM ludy_hr.chat_channel WHERE org_id = $1', [orgId]);
      }
    });
  },
);
