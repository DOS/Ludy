// SPDX-License-Identifier: AGPL-3.0-only
// Stage 8B DB integration & security tests (#5423) on real PostgreSQL 17:
// 1. Opt-in workplace GPS & WiFi geofence CRUD (`hr.attendance.geofence.create`, `update`, `toggle`, `list`),
//    disabled rows never colliding on unique index, duplicate enabled name refused (`HR_GEOFENCE_NAME_EXISTS`).
// 2. Cross-tenant, `le_scope` entity isolation, and RBAC isolation (non-admin staff and viewers read 0 rows
//    of `ludy_hr.workplace_geofence` directly; `self_workplace_geofence_prompts` hides raw BSSID & office coordinates).
// 3. One-shot check-in/out GPS Haversine & WiFi BSSID/SSID verification: advisory vs strict enforcement,
//    raw SQL trigger forgery defense (`attendance_log_insert_guard` / `attendance_log_update_guard`),
//    and zero employee coordinates/BSSID/biometrics stored in `attendance_log` or `audit_event`.
// 4. Metered `Ly` anomaly summary (`generateAttendanceAnomaliesBrief`) for `out_of_zone` check-ins (AI on + AI off)
//    and human manager/HR exception approval/rejection (`hr.attendance.exception.decide`).
// 5. PDPL `hr.payroll.employee.erase` scrubs `attendance_log.note` while preserving geofence summary,
//    and `ludy_kernel.org_purge` deletes both `attendance_log` and `workplace_geofence` cleanly.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  vietnamMonth,
  vietnamToday,
  type HrAdminAttendanceRow,
  type HrAttendanceAnomaliesSnapshot,
  type HrAttendanceListResult,
  type HrAttendanceLogView,
  type HrSelfAttendanceListResult,
  type HrWorkplaceGeofenceListResult,
  type HrWorkplaceGeofenceView,
  type HrWritten,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  parseVaultKey,
  sha256Hex,
  type BlobStore,
} from '@ludy/kernel-runtime';
import { hrCommands, hrQueries } from '@ludy/mod-hr';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { generateAttendanceAnomaliesBrief, type AttendanceAnomaliesAi } from '../src/attendance-coworker-ai.ts';
import { orgPurgeCommand, purgeOrg } from '../src/org-purge.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { enterUser } from './context-token.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

class MemoryStore implements BlobStore {
  readonly blobs = new Map<string, Uint8Array>();
  async put(key: string, bytes: Uint8Array) {
    this.blobs.set(key, bytes);
    return `content:${sha256Hex(bytes)}`;
  }
  async get(key: string) {
    const b = this.blobs.get(key);
    if (!b) throw new Error(`missing blob ${key}`);
    return b;
  }
  async delete(key: string) {
    this.blobs.delete(key);
  }
}

suite('HR Stage 8B opt-in GPS & WiFi workplace geofence check-in (#5423)', () => {
  const dbName = `ludy_test_hr8b_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let rt: Runtime;
  let workerRt: Runtime;
  const store = new MemoryStore();
  const root = parseVaultKey(randomBytes(32).toString('base64'));
  const subjectVault = new SubjectVault(new CredentialVault([root]).deriveKeys(SUBJECT_WRAP_INFO));

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const, sessionId: randomUUID() });
  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function setupGeofenceOrg() {
    const tag = randomUUID().slice(0, 8);
    const db = createDb(appPool);
    const person = (role: string, name: string) =>
      upsertIdentity(db, { issuer: 'hr8b', subject: `${role}-${tag}`, email: `${role}-${tag}@hr8b.test`, name });
    const owner = await person('owner', 'Chủ Doanh Nghiệp');
    const admin = await person('admin', 'Quản Trị Nhân Sự');
    const staffA = await person('staffa', 'Nguyễn Minh Khôi');
    const staffB = await person('staffb', 'Trần Thu Hà');
    const unlinked = await person('unlinked', 'Thành Viên Chưa Gắn');
    const viewer = await person('viewer', 'Người Xem');

    const { orgId } = await createOrg(rt, asUser(owner), `Cty Stage 8B ${tag}`);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'member'), ($1, $5, 'member'), ($1, $6, 'viewer')`,
      [orgId, admin, staffA, staffB, unlinked, viewer],
    );

    const exec = <T>(
      userId: string,
      command: string,
      input: unknown,
      actorOverride?: ReturnType<typeof asUser> | ReturnType<typeof asMfa>,
    ) => rt.execute<T>(command, input, { actor: actorOverride ?? asUser(userId), orgId });
    const query = <T>(userId: string, q: string, input: unknown) =>
      rt.query<T>(q, input, { actor: asUser(userId), orgId });

    const empA = (
      await exec<HrWritten>(
        owner,
        'hr.payroll.employee.add',
        {
          displayName: 'Nguyễn Minh Khôi',
          employment: {
            effectiveFrom: '2020-01-01',
            contractType: 'indefinite',
            region: 'I',
            payBasis: 'monthly',
            baseWage: '15000000',
          },
        },
        asMfa(owner),
      )
    ).employeeId as string;
    await exec(owner, 'hr.payroll.employee.link_member', { employeeId: empA, userId: staffA }, asMfa(owner));

    const empB = (
      await exec<HrWritten>(
        owner,
        'hr.payroll.employee.add',
        {
          displayName: 'Trần Thu Hà',
          employment: {
            effectiveFrom: '2020-01-01',
            contractType: 'indefinite',
            region: 'I',
            payBasis: 'monthly',
            baseWage: '14000000',
          },
        },
        asMfa(owner),
      )
    ).employeeId as string;
    await exec(owner, 'hr.payroll.employee.link_member', { employeeId: empB, userId: staffB }, asMfa(owner));

    const defaultLeId = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default LIMIT 1`,
        [orgId],
      )
    ).rows[0]!.id;

    return { orgId, defaultLeId, owner, admin, staffA, staffB, unlinked, viewer, empA, empB, exec, query };
  }

  beforeAll(async () => {
    const baseClient = new pg.Client({ connectionString: ADMIN as string });
    await baseClient.connect();
    await baseClient.query(`CREATE DATABASE ${dbName}`);
    await baseClient.end();

    const parsed = new URL(ADMIN as string);
    parsed.pathname = `/${dbName}`;
    adminUrl = parsed.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';
    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'test-worker-pw';

    adminPool = createPool({ connectionString: adminUrl, max: 4 });
    appPool = createPool({ connectionString: appUrl.toString(), max: 8 });
    workerPool = createPool({ connectionString: workerUrl.toString(), max: 4 });

    const rtOpts = {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
      subjectVault,
      readAuditKey: randomBytes(32),
      stepUp: 'required' as const,
    };
    rt = new Runtime(createDb(appPool), rtOpts).register({
      commands: [...kernelCommands, ...hrCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries],
    });
    workerRt = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS, subjectVault }).register({
      commands: [...kernelCommands, ...hrCommands, orgPurgeCommand({ store })],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries],
    });
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    await adminPool?.end();
    if (!ADMIN) return;
    const baseClient = new pg.Client({ connectionString: ADMIN });
    await baseClient.connect();
    await baseClient.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await baseClient.end();
  });

  it('enforces geofence CRUD, disabled unique-index safety, advisory/strict GPS & WiFi check-in, Ly summary, human exception approval, RLS/le_scope, and org_purge', async () => {
    const o1 = await setupGeofenceOrg();
    const o2 = await setupGeofenceOrg();
    const today = vietnamToday(new Date());
    const month = vietnamMonth(new Date());

    // 1. Validation & disabled-row collision safety: two disabled geofences with identical names never collide.
    await expect(
      o1.exec(o1.admin, 'hr.attendance.geofence.create', {
        name: 'Văn phòng thiếu quy tắc',
        enabled: true,
      }),
    ).rejects.toMatchObject({ code: 'HR_GEOFENCE_RULE_REQUIRED' });

    await expect(
      o1.exec(o1.admin, 'hr.attendance.geofence.create', {
        name: 'Văn phòng sai MAC',
        wifiBssid: 'invalid-mac-address',
        enabled: true,
      }),
    ).rejects.toMatchObject({ code: 'HR_GEOFENCE_BSSID_INVALID' });

    const disabled1 = await o1.exec<HrWorkplaceGeofenceView>(o1.admin, 'hr.attendance.geofence.create', {
      name: 'Văn phòng Quận 1',
      latitude: 10.7769,
      longitude: 106.7009,
      radiusMeters: 120,
      enabled: false,
    });
    const disabled2 = await o1.exec<HrWorkplaceGeofenceView>(o1.admin, 'hr.attendance.geofence.create', {
      name: 'Văn phòng Quận 1',
      latitude: 10.7769,
      longitude: 106.7009,
      radiusMeters: 120,
      wifiBssid: 'AA-BB-CC-11-22-33',
      wifiSsid: 'Ludy-Q1-5G',
      enforcementMode: 'advisory',
      enabled: false,
    });
    expect(disabled1.enabled).toBe(false);
    expect(disabled2.wifiBssid).toBe('aa:bb:cc:11:22:33');

    // Enabling disabled2 succeeds; enabling disabled1 with the same active name fails with HR_GEOFENCE_NAME_EXISTS.
    const activeGeo = await o1.exec<HrWorkplaceGeofenceView>(o1.admin, 'hr.attendance.geofence.toggle', {
      geofenceId: disabled2.id,
      enabled: true,
    });
    expect(activeGeo.enabled).toBe(true);

    await expect(
      o1.exec(o1.admin, 'hr.attendance.geofence.toggle', {
        geofenceId: disabled1.id,
        enabled: true,
      }),
    ).rejects.toMatchObject({ code: 'HR_GEOFENCE_NAME_EXISTS' });

    // 2. Cross-tenant, RBAC, and le_scope isolation on ludy_hr.workplace_geofence.
    const o2List = await o2.query<HrWorkplaceGeofenceListResult>(o2.owner, 'hr.attendance.geofence.list', {});
    expect(o2List.geofences).toEqual([]);

    for (const who of [o1.staffA, o1.unlinked, o1.viewer]) {
      const client = await appPool.connect();
      try {
        await client.query('BEGIN');
        await enterUser(client, who, o1.orgId);
        const directRows = await client.query(
          `SELECT id FROM ludy_hr.workplace_geofence WHERE org_id = $1`,
          [o1.orgId],
        );
        expect(directRows.rowCount, `direct SELECT for ${who}`).toBe(0);
        await expect(
          client.query(`UPDATE ludy_hr.workplace_geofence SET updated_at = updated_at WHERE org_id = $1`, [o1.orgId]),
        ).resolves.toMatchObject({ rowCount: 0 });
        await expect(
          client.query(`DELETE FROM ludy_hr.workplace_geofence WHERE org_id = $1`, [o1.orgId]),
        ).rejects.toMatchObject({ code: '42501' });
        await client.query('ROLLBACK');
      } finally {
        client.release();
      }
    }

    // Linked employee receives safe prompt metadata (zero raw BSSID MAC or office lat/lon leaked).
    const selfListBefore = await o1.query<HrSelfAttendanceListResult>(o1.staffA, 'hr.self.attendance.list', { month });
    expect(selfListBefore.geofencePolicy?.enabledCount).toBe(1);
    expect(selfListBefore.geofencePolicy?.requiresCoordinates).toBe(true);
    expect(selfListBefore.geofencePolicy?.requiresWifi).toBe(true);
    expect(JSON.stringify(selfListBefore.geofencePolicy)).not.toContain('aa:bb:cc:11:22:33');
    expect(JSON.stringify(selfListBefore.geofencePolicy)).not.toContain('106.7009');

    // Narrowed le_scope on branch B hides branch A's workplace_geofence in SQL.
    const branchB = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
         VALUES ($1, 'Chi nhánh Hà Nội', 'branch', $2) RETURNING id`,
        [o1.orgId, o1.owner],
      )
    ).rows[0]!.id;
    const leClient = await adminPool.connect();
    try {
      await leClient.query('BEGIN');
      await leClient.query(
        `SELECT ludy_kernel.ctx_write(jsonb_build_object(
          'v', 1, 'org', $1::uuid, 'actor', 'user', 'user', $2::uuid, 'role', 'admin', 'le_scope', jsonb_build_array($3::text), 'flags', '[]'::jsonb
        ))`,
        [o1.orgId, o1.admin, branchB],
      );
      await leClient.query('SET LOCAL ROLE ludy_tenant');
      const scopedRows = await leClient.query(
        `SELECT id FROM ludy_hr.workplace_geofence WHERE org_id = $1`,
        [o1.orgId],
      );
      expect(scopedRows.rowCount).toBe(0);
      await leClient.query('ROLLBACK');
    } finally {
      leClient.release();
    }

    // 3. Raw SQL forgery defense: non-admin staffA cannot forge `geofence_status = 'verified'` without passing verification.
    const forgeClient = await appPool.connect();
    try {
      await forgeClient.query('BEGIN');
      await enterUser(forgeClient, o1.staffA, o1.orgId);
      await expect(
        forgeClient.query(
          `INSERT INTO ludy_hr.attendance_log (org_id, legal_entity_id, employee_id, work_date, checked_in_at, check_in_method, status, geofence_status)
           VALUES ($1, $2, $3, (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, pg_catalog.now(), 'web', 'missing_checkout', 'verified')`,
          [o1.orgId, o1.defaultLeId, o1.empA],
        ),
      ).rejects.toMatchObject({ code: '23514' });
      await forgeClient.query('ROLLBACK');
    } finally {
      forgeClient.release();
    }

    // 4. Advisory mode check-in out of zone (staffA ~750m away) -> records out_of_zone + pending exception, zero raw GPS stored.
    const outCheckin = await o1.exec<HrAttendanceLogView>(o1.staffA, 'hr.self.attendance.check_in', {
      method: 'web',
      latitude: 10.7837,
      longitude: 106.7009,
      note: 'Ghé gặp khách hàng sáng',
    });
    expect(outCheckin.geofenceStatus).toBe('out_of_zone');
    expect(outCheckin.geofenceDistanceMeters).toBeGreaterThan(700);
    expect(outCheckin.exceptionStatus).toBe('pending');
    expect(outCheckin.anomalies).toContain('out_of_zone');

    // Verify audit_event contains zero raw coordinates or BSSID strings.
    const auditDump = (
      await adminPool.query<{ detail: string }>(
        `SELECT detail::text AS detail FROM ludy_kernel.audit_event WHERE org_id = $1`,
        [o1.orgId],
      )
    ).rows.map((r) => r.detail).join('\n');
    expect(auditDump).not.toContain('10.7837');
    expect(auditDump).not.toContain('106.7009');
    expect(auditDump).not.toContain('aa:bb:cc:11:22:33');

    // 5. Switch geofence to strict mode + requireOnCheckout -> staffB blocked when out-of-zone or missing signal, passes via office WiFi BSSID!
    await o1.exec<HrWorkplaceGeofenceView>(o1.admin, 'hr.attendance.geofence.update', {
      geofenceId: activeGeo.id,
      name: 'Văn phòng Quận 1',
      latitude: 10.7769,
      longitude: 106.7009,
      radiusMeters: 120,
      wifiBssid: 'aa:bb:cc:11:22:33',
      wifiSsid: 'Ludy-Q1-5G',
      enforcementMode: 'strict',
      requireOnCheckout: true,
      enabled: true,
    });

    await expect(
      o1.exec(o1.staffB, 'hr.self.attendance.check_in', { method: 'web' }),
    ).rejects.toMatchObject({ code: 'HR_ATTENDANCE_GEOFENCE_REQUIRED' });

    await expect(
      o1.exec(o1.staffB, 'hr.self.attendance.check_in', {
        method: 'web',
        latitude: 10.81,
        longitude: 106.72,
      }),
    ).rejects.toMatchObject({ code: 'HR_ATTENDANCE_OUT_OF_ZONE' });

    const wifiCheckinB = await o1.exec<HrAttendanceLogView>(o1.staffB, 'hr.self.attendance.check_in', {
      method: 'web',
      wifiBssid: 'AA-BB-CC-11-22-33',
    });
    expect(wifiCheckinB.geofenceStatus).toBe('verified');
    expect(wifiCheckinB.wifiVerified).toBe(true);
    expect(wifiCheckinB.exceptionStatus).toBeNull();

    // Checkout under strict requireOnCheckout blocks without signal and succeeds within GPS radius.
    await expect(
      o1.exec(o1.staffB, 'hr.self.attendance.check_out', { workDate: today }),
    ).rejects.toMatchObject({ code: 'HR_ATTENDANCE_GEOFENCE_REQUIRED' });

    const checkoutB = await o1.exec<HrAttendanceLogView>(o1.staffB, 'hr.self.attendance.check_out', {
      workDate: today,
      latitude: 10.777,
      longitude: 106.701,
    });
    expect(checkoutB.checkoutGeofenceStatus).toBe('verified');
    expect(checkoutB.checkoutDistanceMeters).toBeLessThanOrEqual(120);

    // 6. Metered Ly anomaly summary (AI off + AI on pseudonymized) & human manager exception approval.
    const ports = {
      read: (input: { month?: string; legalEntityId?: string; lang?: 'vi' | 'en' }) =>
        o1.query<HrAttendanceAnomaliesSnapshot>(o1.admin, 'hr.attendance.anomalies.read', input),
      record: async (m: string, le: string, aiReason: 'ok' | 'off' | 'budget' | 'rate_limited' | 'unavailable' | 'refused') => {
        await o1.exec(o1.admin, 'hr.attendance.anomalies.audit', { month: m, legalEntityId: le, aiReason });
      },
    };
    const offAi: AttendanceAnomaliesAi = { reader: null, budget: new DraftBudget() };
    const briefOff = await generateAttendanceAnomaliesBrief(offAi, ports, o1.orgId, o1.admin, { month, lang: 'vi' });
    expect(briefOff.ai).toEqual({ ok: false, reason: 'off' });
    expect(briefOff.anomalies.some((a) => a.kind === 'out_of_zone')).toBe(true);
    expect(briefOff.summary).toContain('ngoài vùng chấm công quy định');

    let seenItemsCount = 0;
    const onAi: AttendanceAnomaliesAi = {
      reader: {
        attendanceAnomalies: async (inp) => {
          seenItemsCount = inp.anomalies.length;
          return {
            summary: `Tháng ${inp.month} có ${inp.anomalies.length} lượt ngoài vùng chấm công cần quản lý duyệt ngoại lệ.`,
            highlights: [`${inp.anomalies[0]!.employeeName} (${inp.anomalies[0]!.workDate}): chờ duyệt ngoại lệ.`],
            ai: { ok: true, reason: 'ok' },
          };
        },
      },
      budget: new DraftBudget(),
    };
    const briefOn = await generateAttendanceAnomaliesBrief(onAi, ports, o1.orgId, o1.admin, { month, lang: 'vi' });
    expect(seenItemsCount).toBeGreaterThan(0);
    expect(briefOn.ai).toEqual({ ok: true, reason: 'ok' });

    // Human exception approval clears the out_of_zone anomaly from unresolved anomalies!
    const approvedExc = await o1.exec<HrAdminAttendanceRow>(o1.admin, 'hr.attendance.exception.decide', {
      logId: outCheckin.id,
      decision: 'approved',
      note: 'Đã xác nhận đi gặp khách hàng Q1',
    });
    expect(approvedExc.exceptionStatus).toBe('approved');
    expect(approvedExc.anomalies).not.toContain('out_of_zone');

    const adminListAfter = await o1.query<HrAttendanceListResult>(o1.admin, 'hr.attendance.list', { month });
    expect(adminListAfter.anomalies.filter((a) => a.logId === outCheckin.id && a.kind === 'out_of_zone')).toEqual([]);

    // 7. PDPL employee erasure scrubs note while preserving geofence summary, and org_purge cleans all rows.
    await o1.exec(o1.owner, 'hr.payroll.employee.end', { employeeId: o1.empA, endedOn: '2026-12-31' });
    const erasePrep = await adminPool.connect();
    try {
      await erasePrep.query('BEGIN');
      await erasePrep.query('SET LOCAL session_replication_role = replica');
      await erasePrep.query(
        `UPDATE ludy_hr.payroll_employee
            SET ended_on = ((pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - interval '10 years 1 day')::date
          WHERE org_id = $1 AND id = $2`,
        [o1.orgId, o1.empA],
      );
      await erasePrep.query('COMMIT');
    } finally {
      erasePrep.release();
    }
    await o1.exec(o1.owner, 'hr.payroll.employee.erase', { employeeId: o1.empA }, asMfa(o1.owner));

    const erasedLog = (
      await adminPool.query<{ note: string | null; geofence_status: string; exception_status: string | null }>(
        `SELECT note, geofence_status, exception_status FROM ludy_hr.attendance_log WHERE org_id = $1 AND id = $2`,
        [o1.orgId, outCheckin.id],
      )
    ).rows[0]!;
    expect(erasedLog.note).toBeNull();
    expect(erasedLog.geofence_status).toBe('out_of_zone');
    expect(erasedLog.exception_status).toBe('approved');

    const dayMs = 24 * 60 * 60 * 1000;
    const pClient = await adminPool.connect();
    try {
      await pClient.query('BEGIN');
      await pClient.query('SET LOCAL session_replication_role = replica');
      await pClient.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1`, [o1.orgId]);
      await pClient.query('COMMIT');
      await pClient.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1, $2, 'user', $3, 'kernel.org.offboard', $4, 'ok', $5, '{}'),
                ($1, $6, 'system', NULL, 'kernel.org.export.record', $7, 'ok', $5, '{"format":"crove.org-export.v2","file_count":1}')`,
        [
          o1.orgId,
          new Date(Date.now() - 40 * dayMs),
          o1.owner,
          randomUUID(),
          '0'.repeat(64),
          new Date(Date.now() - 31 * dayMs),
          randomUUID(),
        ],
      );
    } finally {
      pClient.release();
    }

    const purged = await purgeOrg(workerRt, 30, { ref: o1.orgId, reason: 'Stage 8B cleanup' });
    expect(purged.kind).toBe('purged');

    for (const tbl of ['ludy_hr.attendance_log', 'ludy_hr.workplace_geofence']) {
      const left = (
        await adminPool.query<{ c: string }>(`SELECT count(*)::text AS c FROM ${tbl} WHERE org_id = $1`, [o1.orgId])
      ).rows[0]?.c;
      expect(left, tbl).toBe('0');
    }
  });

  it('re-opens pending exception on out-of-zone checkout after mid-shift approval, audits kernel.legal_entity on create, and bounds geofence list to 200 (#5709)', async () => {
    const o = await setupGeofenceOrg();
    const today = vietnamToday(new Date());
    const month = vietnamMonth(new Date());

    // 1. Pre-insert target type on hr.attendance.geofence.create uses kernel.legal_entity (or null when omitted).
    const geo = await o.exec<HrWorkplaceGeofenceView>(o.admin, 'hr.attendance.geofence.create', {
      legalEntityId: o.defaultLeId,
      name: 'Văn phòng Quận 1',
      latitude: 10.7769,
      longitude: 106.7009,
      radiusMeters: 120,
      enforcementMode: 'advisory',
      requireOnCheckout: true,
      enabled: true,
    });
    expect(geo.requireOnCheckout).toBe(true);

    const createWithLeAudit = (
      await adminPool.query<{ target_type: string | null; target_id: string | null }>(
        `SELECT target_type, target_id
           FROM ludy_kernel.audit_event
          WHERE org_id = $1
            AND command = 'hr.attendance.geofence.create'
          ORDER BY occurred_at DESC, id DESC
          LIMIT 1`,
        [o.orgId],
      )
    ).rows[0];
    expect(createWithLeAudit).toEqual({
      target_type: 'kernel.legal_entity',
      target_id: o.defaultLeId,
    });

    await o.exec<HrWorkplaceGeofenceView>(o.admin, 'hr.attendance.geofence.create', {
      name: 'Chi nhánh dự phòng',
      latitude: 10.8,
      longitude: 106.72,
      radiusMeters: 150,
      enabled: false,
    });
    const createWithoutLeAudit = (
      await adminPool.query<{ target_type: string | null; target_id: string | null }>(
        `SELECT target_type, target_id
           FROM ludy_kernel.audit_event
          WHERE org_id = $1
            AND command = 'hr.attendance.geofence.create'
          ORDER BY occurred_at DESC, id DESC
          LIMIT 1`,
        [o.orgId],
      )
    ).rows[0];
    expect(createWithoutLeAudit).toEqual({
      target_type: null,
      target_id: null,
    });

    // 2. Morning check-in out_of_zone -> admin approves mid-shift -> evening out_of_zone checkout re-opens pending.
    const morningA = await o.exec<HrAttendanceLogView>(o.staffA, 'hr.self.attendance.check_in', {
      method: 'web',
      latitude: 10.7837,
      longitude: 106.7009,
      note: 'Gặp khách hàng buổi sáng',
    });
    expect(morningA.geofenceStatus).toBe('out_of_zone');
    expect(morningA.exceptionStatus).toBe('pending');
    expect(morningA.anomalies).toContain('out_of_zone');

    const approvedMidShift = await o.exec<HrAdminAttendanceRow>(o.admin, 'hr.attendance.exception.decide', {
      logId: morningA.id,
      decision: 'approved',
      note: 'Đã duyệt check-in gặp khách hàng sáng',
    });
    expect(approvedMidShift.exceptionStatus).toBe('approved');
    expect(approvedMidShift.exceptionDecidedAt).toBeTruthy();
    expect(approvedMidShift.anomalies).not.toContain('out_of_zone');

    // Raw SQL trigger defense: self-checkout cannot keep exception_status = 'approved' when checkout is out_of_zone.
    const forgeCheckoutClient = await appPool.connect();
    try {
      await forgeCheckoutClient.query('BEGIN');
      await enterUser(forgeCheckoutClient, o.staffA, o.orgId);
      const verdict = (
        await forgeCheckoutClient.query<{ status: string; distance_meters: number | null; wifi_verified: boolean | null }>(
          `SELECT status, distance_meters, wifi_verified
             FROM ludy_hr.verify_attendance_geofence($1::uuid, $2::uuid, 'checkout', $3::double precision, $4::double precision, NULL, NULL)`,
          [o.orgId, o.defaultLeId, 10.788, 106.7009],
        )
      ).rows[0]!;
      expect(verdict.status).toBe('out_of_zone');
      await expect(
        forgeCheckoutClient.query(
          `UPDATE ludy_hr.attendance_log
              SET checked_out_at = GREATEST(checked_in_at, pg_catalog.now()),
                  worked_minutes = LEAST(1440, GREATEST(0, pg_catalog.floor(pg_catalog.date_part('epoch', GREATEST(checked_in_at, pg_catalog.now()) - checked_in_at) / 60)))::integer,
                  status = CASE WHEN pg_catalog.floor(pg_catalog.date_part('epoch', GREATEST(checked_in_at, pg_catalog.now()) - checked_in_at) / 60) >= 360 THEN 'present' ELSE 'half_day' END,
                  checkout_geofence_status = $3,
                  checkout_distance_meters = $4,
                  checkout_wifi_verified = $5,
                  exception_status = 'approved',
                  updated_at = pg_catalog.now()
            WHERE org_id = $1 AND id = $2`,
          [o.orgId, morningA.id, verdict.status, verdict.distance_meters, verdict.wifi_verified],
        ),
      ).rejects.toThrow(/self checkout geofence summary must match server verification/);
      await forgeCheckoutClient.query('ROLLBACK');
    } finally {
      forgeCheckoutClient.release();
    }

    // Legitimate self-checkout out_of_zone re-opens exception_status = 'pending' while preserving check-in approval context.
    const checkoutReopened = await o.exec<HrAttendanceLogView>(o.staffA, 'hr.self.attendance.check_out', {
      workDate: today,
      latitude: 10.788,
      longitude: 106.7009,
      note: 'Check-out từ văn phòng khách hàng',
    });
    expect(checkoutReopened.checkoutGeofenceStatus).toBe('out_of_zone');
    expect(checkoutReopened.checkoutDistanceMeters).toBeGreaterThan(1000);
    expect(checkoutReopened.exceptionStatus).toBe('pending');
    expect(checkoutReopened.exceptionDecidedAt).toBe(approvedMidShift.exceptionDecidedAt);
    expect(checkoutReopened.note).toContain('Đã duyệt check-in gặp khách hàng sáng');
    expect(checkoutReopened.note).toContain('Check-out từ văn phòng khách hàng');
    expect(checkoutReopened.anomalies).toContain('out_of_zone');

    const checkoutAudit = (
      await adminPool.query<{ detail: Record<string, unknown> }>(
        `SELECT detail
           FROM ludy_kernel.audit_event
          WHERE org_id = $1
            AND command = 'hr.self.attendance.check_out'
          ORDER BY occurred_at DESC, id DESC
          LIMIT 1`,
        [o.orgId],
      )
    ).rows[0]?.detail;
    expect(checkoutAudit?.exceptionReopened).toBe(true);
    expect(checkoutAudit?.priorExceptionStatus).toBe('approved');

    const adminListAfterReopen = await o.query<HrAttendanceListResult>(o.admin, 'hr.attendance.list', { month });
    const reopenedAnomaly = adminListAfterReopen.anomalies.find(
      (a) => a.logId === morningA.id && a.kind === 'out_of_zone',
    );
    expect(reopenedAnomaly).toMatchObject({
      logId: morningA.id,
      kind: 'out_of_zone',
      exceptionStatus: 'pending',
      distanceMeters: checkoutReopened.checkoutDistanceMeters,
    });

    // Contrast case: morning check-in out_of_zone -> admin approves mid-shift -> evening IN-ZONE checkout stays approved.
    const morningB = await o.exec<HrAttendanceLogView>(o.staffB, 'hr.self.attendance.check_in', {
      method: 'web',
      latitude: 10.7837,
      longitude: 106.7009,
    });
    await o.exec<HrAdminAttendanceRow>(o.admin, 'hr.attendance.exception.decide', {
      logId: morningB.id,
      decision: 'approved',
    });
    const checkoutInZoneB = await o.exec<HrAttendanceLogView>(o.staffB, 'hr.self.attendance.check_out', {
      workDate: today,
      latitude: 10.777,
      longitude: 106.701,
    });
    expect(checkoutInZoneB.checkoutGeofenceStatus).toBe('verified');
    expect(checkoutInZoneB.exceptionStatus).toBe('approved');
    expect(checkoutInZoneB.anomalies).not.toContain('out_of_zone');

    // 3. Defensive 200-row limit on admin geofence list queries (hr.attendance.geofence.list & hr.attendance.list).
    await adminPool.query(
      `INSERT INTO ludy_hr.workplace_geofence (org_id, legal_entity_id, name, enabled)
       SELECT $1, $2, 'Điểm phụ ' || g::text, false
         FROM pg_catalog.generate_series(1, 205) AS g`,
      [o.orgId, o.defaultLeId],
    );
    const boundedGeofenceList = await o.query<HrWorkplaceGeofenceListResult>(
      o.admin,
      'hr.attendance.geofence.list',
      { legalEntityId: o.defaultLeId },
    );
    expect(boundedGeofenceList.geofences).toHaveLength(200);
    expect(boundedGeofenceList.geofences[0]?.id).toBe(geo.id);

    const boundedAttendanceList = await o.query<HrAttendanceListResult>(o.admin, 'hr.attendance.list', {
      month,
      legalEntityId: o.defaultLeId,
    });
    expect(boundedAttendanceList.geofences).toHaveLength(200);
  });
});
