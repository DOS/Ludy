// SPDX-License-Identifier: AGPL-3.0-only
// Wave 36-3 (#13685) PostgreSQL 17 DB integration tests:
// Visual Onboarding Day 1-90 & Exit Checklist Journey (`ludy_hr.employee_journey_item`).
// Verifies cross-org RLS isolation, RBAC (owner/admin manage; employee reads own non-sensitive items only),
// idempotent starter template creation, complete/reopen/remove commands, zero-PII AI audit & AI-off fallback,
// PDPL employee erasure redaction, and ON DELETE CASCADE org_purge cleanup without restating org_purge.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { orgPurgeCommand } from '../src/org-purge.ts';
import type {
  HrJourneyAiAuditResult,
  HrJourneyCreateFromTemplateResult,
  HrJourneyItemActionResult,
  HrJourneyItemView,
  HrJourneyListResult,
  HrWritten,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  parseVaultKey,
} from '@ludy/kernel-runtime';
import { hrCommands, hrQueries, type HrJourneyAiAuditSource } from '@ludy/mod-hr';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { auditHrJourneyWithLy, hrJourneyAi, type HrJourneyAiPorts } from '../src/hr-journey-ai.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { createTestDatabase, dropTestDatabase } from './fixtures/test-db.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('HR Wave 36-3 employee journey checklist (#13685)', () => {
  const dbName = `ludy_test_hr_journey_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let rt: Runtime;
  let workerRt: Runtime;

  const root = parseVaultKey(randomBytes(32).toString('base64'));
  const broker = new CredentialVault([root]);
  const subjectVault = new SubjectVault(broker.deriveKeys(SUBJECT_WRAP_INFO));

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
    mfaAt: Math.floor(Date.now() / 1000),
    sessionId: randomUUID(),
  });

  async function setupOrg() {
    const tag = randomUUID().slice(0, 8);
    const db = createDb(appPool);
    const person = (role: string, name: string) =>
      upsertIdentity(db, {
        issuer: 'hrjourney',
        subject: `${role}-${tag}`,
        email: `${role}-${tag}@hrjourney.test`,
        name,
      });

    const owner = await person('owner', 'Chu Doanh Nghiep Journey');
    const admin = await person('admin', 'HR Admin Journey');
    const member = await person('member', 'Nhan Vien Journey');
    const viewer = await person('viewer', 'Nguoi Xem Journey');

    const { orgId } = await createOrg(rt, asUser(owner), `Cty Journey ${tag}`);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'),
              ($1, $3, 'member'),
              ($1, $4, 'viewer')`,
      [orgId, admin, member, viewer],
    );

    const exec = <T>(userId: string, command: string, input: unknown) =>
      rt.execute<T>(command, input, { actor: asUser(userId), orgId });

    const query = <T>(userId: string, q: string, input: unknown) =>
      rt.query<T>(q, input, { actor: asUser(userId), orgId });

    const emp = await exec<HrWritten>(owner, 'hr.payroll.employee.add', {
      displayName: 'Tran Thi Minh Thu',
      userId: member,
      employment: {
        effectiveFrom: '2026-12-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '15000000',
      },
    });
    const employeeId = emp.employeeId!;

    return { orgId, owner, admin, member, viewer, employeeId, exec, query };
  }

  beforeAll(async () => {
    await createTestDatabase(ADMIN as string, dbName);

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'app_pw', ludy_worker: 'worker_pw' });

    const appUrlObj = new URL(adminUrl);
    appUrlObj.username = 'ludy_app';
    appUrlObj.password = 'app_pw';
    appUrl = appUrlObj.toString();

    const workerUrlObj = new URL(adminUrl);
    workerUrlObj.username = 'ludy_worker';
    workerUrlObj.password = 'worker_pw';

    adminPool = createPool({ connectionString: adminUrl, max: 2, resetOnRelease: false });
    appPool = createPool({ connectionString: appUrl, max: 4 });
    workerPool = createPool({ connectionString: workerUrlObj.toString(), max: 2 });

    const register = (pool: pg.Pool) =>
      new Runtime(createDb(pool), {
        manifests: TEST_MANIFESTS,
        sessions: createSessionStatusSource('off'),
        subjectVault,
        readAuditKey: randomBytes(32),
        stepUp: 'required',
      }).register({
        commands: [...kernelCommands, ...hrCommands],
        queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries],
      });

    rt = register(appPool);
    workerRt = register(workerPool).register({
      commands: [
        orgPurgeCommand({
          store: {
            put: async () => 'gen-0',
            get: async () => new Uint8Array(),
            delete: async () => {},
          },
        }),
      ],
    });
  }, 120_000);

  afterAll(async () => {
    await Promise.all([adminPool?.end(), appPool?.end(), workerPool?.end()]);
    if (!ADMIN) return;
    await dropTestDatabase(ADMIN, dbName);
  });

  it('seeds onboarding/exit starter templates idempotently, tracks completion, isolates orgs, enforces RBAC, runs AI-off audit, and cascades on org_purge', async () => {
    const o = await setupOrg();
    const other = await setupOrg();

    // 1. Idempotent starter template creation using server-resolved onboarding default anchor
    //    (earliest payroll_employment.effective_from = '2026-12-01').
    const seed1 = await o.exec<HrJourneyCreateFromTemplateResult>(
      o.admin,
      'hr.journey.create_from_template',
      {
        employeeId: o.employeeId,
        journeyKind: 'onboarding',
        language: 'vi',
      },
    );
    expect(seed1.insertedCount).toBe(12);
    expect(seed1.existingCount).toBe(0);

    const seed2 = await o.exec<HrJourneyCreateFromTemplateResult>(
      o.admin,
      'hr.journey.create_from_template',
      {
        employeeId: o.employeeId,
        journeyKind: 'onboarding',
        language: 'vi',
      },
    );
    expect(seed2.insertedCount).toBe(0);
    expect(seed2.existingCount).toBe(12);

    // 2. Exit starter template creation = 5 items.
    const exitSeed = await o.exec<HrJourneyCreateFromTemplateResult>(
      o.admin,
      'hr.journey.create_from_template',
      {
        employeeId: o.employeeId,
        journeyKind: 'exit',
        anchorDate: '2026-12-20',
        language: 'en',
      },
    );
    expect(exitSeed.insertedCount).toBe(5);

    // 3. Employee self_list returns ONLY non-sensitive items, AND direct RLS query enforces is_sensitive = false.
    const adminOnb = await o.query<HrJourneyListResult>(o.admin, 'hr.journey.list', {
      employeeId: o.employeeId,
      journeyKind: 'onboarding',
    });
    expect(adminOnb.total).toBe(12);
    expect(adminOnb.anchorDate).toBe('2026-12-01');
    expect(adminOnb.items.find((i) => i.templateKey === 'onb_d1_paperwork_contract')?.dueOn).toBe(
      '2026-12-01',
    );
    expect(adminOnb.items.find((i) => i.templateKey === 'onb_d30_training_basics')?.dueOn).toBe(
      '2026-12-31',
    );
    expect(adminOnb.items.some((item) => item.isSensitive)).toBe(true);

    const selfOnb = await o.query<HrJourneyListResult>(o.member, 'hr.journey.self_list', {
      journeyKind: 'onboarding',
    });
    expect(selfOnb.total).toBe(adminOnb.items.filter((i) => !i.isSensitive).length);
    expect(selfOnb.items.every((item) => !item.isSensitive)).toBe(true);

    // 3a. Before ended_on is set, owner/admin still see pre-seeded exit items AND the persisted custom
    //     anchorDate ('2026-12-20'), while self_list and direct RLS SELECT hide ALL exit items (including is_sensitive = false).
    const adminExitBeforeEnd = await o.query<HrJourneyListResult>(o.admin, 'hr.journey.list', {
      employeeId: o.employeeId,
      journeyKind: 'exit',
    });
    expect(adminExitBeforeEnd.total).toBe(5);
    expect(adminExitBeforeEnd.anchorDate).toBe('2026-12-20');
    expect(adminExitBeforeEnd.items.some((item) => !item.isSensitive)).toBe(true);
    expect(adminExitBeforeEnd.items.some((item) => item.isSensitive)).toBe(true);

    const selfExitBeforeEnd = await o.query<HrJourneyListResult>(o.member, 'hr.journey.self_list', {
      journeyKind: 'exit',
    });
    expect(selfExitBeforeEnd.anchorDate).toBeNull();
    expect(selfExitBeforeEnd.total).toBe(0);
    expect(selfExitBeforeEnd.items).toEqual([]);

    const rlsClient = await adminPool.connect();
    let rlsBroken = false;
    try {
      await rlsClient.query('BEGIN');
      await rlsClient.query(
        `SELECT ludy_kernel.ctx_write(jsonb_build_object(
          'v', 1, 'org', $1::uuid, 'actor', 'user', 'user', $2::uuid, 'role', 'member',
          'le_scope', '["*"]'::jsonb, 'flags', '[]'::jsonb
        ))`,
        [o.orgId, o.member],
      );
      await rlsClient.query('SET LOCAL ROLE ludy_tenant');
      const sensitiveRows = await rlsClient.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt FROM ludy_hr.employee_journey_item WHERE org_id = $1 AND employee_id = $2 AND is_sensitive = true`,
        [o.orgId, o.employeeId],
      );
      expect(Number(sensitiveRows.rows[0]?.cnt ?? 0)).toBe(0);
      const visibleRows = await rlsClient.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt FROM ludy_hr.employee_journey_item WHERE org_id = $1 AND employee_id = $2 AND journey_kind = 'onboarding'`,
        [o.orgId, o.employeeId],
      );
      expect(Number(visibleRows.rows[0]?.cnt ?? 0)).toBe(selfOnb.total);
      const hiddenExitRows = await rlsClient.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt FROM ludy_hr.employee_journey_item WHERE org_id = $1 AND employee_id = $2 AND journey_kind = 'exit'`,
        [o.orgId, o.employeeId],
      );
      expect(Number(hiddenExitRows.rows[0]?.cnt ?? 0)).toBe(0);
      const hiddenNonSensitiveExitRows = await rlsClient.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt FROM ludy_hr.employee_journey_item WHERE org_id = $1 AND employee_id = $2 AND journey_kind = 'exit' AND is_sensitive = false`,
        [o.orgId, o.employeeId],
      );
      expect(Number(hiddenNonSensitiveExitRows.rows[0]?.cnt ?? 0)).toBe(0);
      await rlsClient.query('ROLLBACK');
    } catch (err) {
      await rlsClient.query('ROLLBACK').catch(() => {
        rlsBroken = true;
      });
      throw err;
    } finally {
      rlsClient.release(rlsBroken);
    }

    // 3b. templateKey mismatch & duplicate rejected cleanly.
    await expect(
      o.exec(o.owner, 'hr.journey.add_item', {
        employeeId: o.employeeId,
        journeyKind: 'onboarding',
        milestone: 'day_90',
        category: 'paperwork',
        templateKey: 'onb_d1_paperwork_contract',
        title: 'Mismatched milestone',
      }),
    ).rejects.toMatchObject({ code: 'HR_JOURNEY_INVALID_TEMPLATE_KEY' });
    await expect(
      o.exec(o.owner, 'hr.journey.add_item', {
        employeeId: o.employeeId,
        journeyKind: 'onboarding',
        milestone: 'day_1',
        category: 'paperwork',
        templateKey: 'onb_d1_paperwork_contract',
        title: 'Duplicate template key',
      }),
    ).rejects.toMatchObject({ code: 'HR_JOURNEY_TEMPLATE_EXISTS' });

    // 4. RBAC: member and viewer cannot manage or read full list.
    await expect(
      o.query(o.member, 'hr.journey.list', { employeeId: o.employeeId, journeyKind: 'onboarding' }),
    ).rejects.toThrow();
    await expect(
      o.exec(o.member, 'hr.journey.complete_item', { itemId: selfOnb.items[0]!.id }),
    ).rejects.toThrow();
    await expect(
      o.exec(o.viewer, 'hr.journey.add_item', {
        employeeId: o.employeeId,
        journeyKind: 'onboarding',
        milestone: 'day_1',
        category: 'orientation',
        title: 'Blocked viewer step',
      }),
    ).rejects.toThrow();

    // 5. Cross-org isolation: other org owner cannot read or mutate org A employee journey.
    await expect(
      other.query(other.owner, 'hr.journey.list', {
        employeeId: o.employeeId,
        journeyKind: 'onboarding',
      }),
    ).rejects.toThrow();

    // 6. Add custom item -> complete -> reopen -> remove.
    const custom = await o.exec<HrJourneyItemView>(o.owner, 'hr.journey.add_item', {
      employeeId: o.employeeId,
      journeyKind: 'onboarding',
      milestone: 'day_30',
      category: 'training',
      title: 'Shadow customer support queue',
      description: 'Complete two guided calls',
      ownerRole: 'manager',
      dueOn: '2026-12-10',
      isSensitive: false,
    });
    expect(custom.status).toBe('pending');

    const completed = await o.exec<HrJourneyItemActionResult>(o.owner, 'hr.journey.complete_item', {
      itemId: custom.id,
    });
    expect(completed.status).toBe('completed');

    const reopened = await o.exec<HrJourneyItemActionResult>(o.owner, 'hr.journey.reopen_item', {
      itemId: custom.id,
    });
    expect(reopened.status).toBe('pending');

    const removed = await o.exec<HrJourneyItemActionResult>(o.owner, 'hr.journey.remove_item', {
      itemId: custom.id,
    });
    expect(removed.status).toBe('removed');

    // 7. Zero-PII Ly audit AI-off fallback + kill-switch enforcement.
    const ports: HrJourneyAiPorts = {
      readSource: (input) =>
        o.query<HrJourneyAiAuditSource>(o.owner, 'hr.journey.ai_audit_source', input),
      recordAudit: (input) => o.exec(o.owner, 'hr.journey.ai_audit', input),
      isAiStopped: async () => false,
    };
    const auditOut: HrJourneyAiAuditResult = await auditHrJourneyWithLy(
      hrJourneyAi(null, new DraftBudget()),
      ports,
      rt,
      o.orgId,
      asUser(o.owner),
      { employeeId: o.employeeId, journeyKind: 'onboarding', language: 'vi', withAi: false },
    );
    expect(auditOut.usedAi).toBe(false);
    expect(auditOut.status).toBe('off');
    expect(auditOut.tainted).toBe(true);
    expect(auditOut.humanApprovalRequired).toBe(true);

    // 7b. Two consecutive AI audit calls succeed without DraftBudget lock leak (ticket.release in finally).
    const mockAi = hrJourneyAi(
      {
        hrJourneyAudit: async () => ({
          summary: 'Da hoan thanh 0/12 buoc, can theo doi cac buoc qua han.',
          deterministic: {
            summary: 'Da hoan thanh 0/12 buoc.',
            overdueCount: 0,
            missingMilestones: [],
            missingCategories: [],
            proposals: [],
            usedAi: false,
          },
          proposals: [],
          usedAi: true,
          ai: { ok: true, reason: 'ok' },
        }),
      },
      new DraftBudget({ perUserPerMinute: 10, perOrgPerMinute: 10 }),
    );
    const firstAi = await auditHrJourneyWithLy(
      mockAi,
      ports,
      rt,
      o.orgId,
      asUser(o.owner),
      { employeeId: o.employeeId, journeyKind: 'onboarding', language: 'vi', withAi: true },
    );
    const secondAi = await auditHrJourneyWithLy(
      mockAi,
      ports,
      rt,
      o.orgId,
      asUser(o.owner),
      { employeeId: o.employeeId, journeyKind: 'onboarding', language: 'vi', withAi: true },
    );
    expect(firstAi.status).toBe('used');
    expect(secondAi.status).toBe('used');

    // 7c. Kill switch stops AI before model call.
    let genCalled = false;
    await adminPool.query(
      `INSERT INTO ludy_kernel.kill_switch (org_id, scope, target, reason, engaged_by)
       VALUES ($1, 'module', 'hr', 'test pause', $2)`,
      [o.orgId, o.owner],
    );
    const stoppedOut = await auditHrJourneyWithLy(
      hrJourneyAi(
        {
          hrJourneyAudit: async () => {
            genCalled = true;
            throw new Error('must not call model while kill switch is active');
          },
        },
        new DraftBudget(),
      ),
      { ...ports, isAiStopped: async () => true },
      rt,
      o.orgId,
      asUser(o.owner),
      { employeeId: o.employeeId, journeyKind: 'onboarding', language: 'vi', withAi: true },
    );
    expect(genCalled).toBe(false);
    expect(stoppedOut.status).toBe('off');
    expect(stoppedOut.usedAi).toBe(false);

    // 7c. PDPL employee.erase redacts journey rows and blocks new checklist writes.
    await o.exec(o.owner, 'hr.payroll.employee.end', {
      employeeId: o.employeeId,
      endedOn: '2026-12-20',
    });
    const exitListAfterEnd = await o.query<HrJourneyListResult>(o.owner, 'hr.journey.list', {
      employeeId: o.employeeId,
      journeyKind: 'exit',
    });
    expect(exitListAfterEnd.anchorDate).toBe('2026-12-20');

    // After ended_on is set, self_list and direct RLS SELECT reveal non-sensitive exit items while keeping sensitive exit items hidden.
    const expectedSelfExitCount = exitListAfterEnd.items.filter((i) => !i.isSensitive).length;
    expect(expectedSelfExitCount).toBeGreaterThan(0);
    const selfExitAfterEnd = await o.query<HrJourneyListResult>(o.member, 'hr.journey.self_list', {
      journeyKind: 'exit',
    });
    expect(selfExitAfterEnd.anchorDate).toBe('2026-12-20');
    expect(selfExitAfterEnd.total).toBe(expectedSelfExitCount);
    expect(selfExitAfterEnd.items.every((item) => !item.isSensitive)).toBe(true);

    const exitRlsClient = await adminPool.connect();
    let exitRlsBroken = false;
    try {
      await exitRlsClient.query('BEGIN');
      await exitRlsClient.query(
        `SELECT ludy_kernel.ctx_write(jsonb_build_object(
          'v', 1, 'org', $1::uuid, 'actor', 'user', 'user', $2::uuid, 'role', 'member',
          'le_scope', '["*"]'::jsonb, 'flags', '[]'::jsonb
        ))`,
        [o.orgId, o.member],
      );
      await exitRlsClient.query('SET LOCAL ROLE ludy_tenant');
      const visibleExitRows = await exitRlsClient.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt FROM ludy_hr.employee_journey_item WHERE org_id = $1 AND employee_id = $2 AND journey_kind = 'exit'`,
        [o.orgId, o.employeeId],
      );
      expect(Number(visibleExitRows.rows[0]?.cnt ?? 0)).toBe(expectedSelfExitCount);
      const sensitiveExitRows = await exitRlsClient.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt FROM ludy_hr.employee_journey_item WHERE org_id = $1 AND employee_id = $2 AND journey_kind = 'exit' AND is_sensitive = true`,
        [o.orgId, o.employeeId],
      );
      expect(Number(sensitiveExitRows.rows[0]?.cnt ?? 0)).toBe(0);
      await exitRlsClient.query('ROLLBACK');
    } catch (err) {
      await exitRlsClient.query('ROLLBACK').catch(() => {
        exitRlsBroken = true;
      });
      throw err;
    } finally {
      exitRlsClient.release(exitRlsBroken);
    }

    await adminPool.query(
      `UPDATE ludy_hr.payroll_employee
          SET ended_on = ((now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - interval '10 years 1 day')::date
        WHERE org_id = $1 AND id = $2`,
      [o.orgId, o.employeeId],
    );
    await rt.execute(
      'hr.payroll.employee.erase',
      { employeeId: o.employeeId },
      { actor: asMfa(o.owner), orgId: o.orgId },
    );
    const erasedCheck = await adminPool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt
         FROM ludy_hr.employee_journey_item
        WHERE org_id = $1 AND employee_id = $2
          AND (title <> '[erased]' OR description IS NOT NULL OR assigned_user_id IS NOT NULL)`,
      [o.orgId, o.employeeId],
    );
    expect(Number(erasedCheck.rows[0]?.cnt ?? 0)).toBe(0);
    await expect(
      o.exec(o.owner, 'hr.journey.add_item', {
        employeeId: o.employeeId,
        journeyKind: 'onboarding',
        milestone: 'day_1',
        category: 'orientation',
        title: 'Must be blocked after erase',
      }),
    ).rejects.toMatchObject({ code: 'HR_EMPLOYEE_ERASED' });
    await expect(
      o.exec(o.owner, 'hr.journey.create_from_template', {
        employeeId: o.employeeId,
        journeyKind: 'onboarding',
      }),
    ).rejects.toMatchObject({ code: 'HR_EMPLOYEE_ERASED' });

    // 8. Org purge cascades cleanly without restating ludy_kernel.org_purge.
    const adminClient = await adminPool.connect();
    try {
      await adminClient.query('BEGIN');
      await adminClient.query('SET LOCAL session_replication_role = replica');
      await adminClient.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1`, [o.orgId]);
      await adminClient.query('COMMIT');
      await adminClient.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1, now() - interval '40 days', 'user', $2, 'kernel.org.offboard', $3, 'ok', $5, '{}'::jsonb),
                ($1, now() - interval '31 days', 'system', NULL, 'kernel.org.export.record', $4, 'ok', $5, $6)`,
        [
          o.orgId,
          o.owner,
          randomUUID(),
          randomUUID(),
          '0'.repeat(64),
          JSON.stringify({ format: 'crove.org-export.v2', file_count: 2 }),
        ],
      );
    } finally {
      adminClient.release();
    }
    await workerRt.execute(
      'kernel.org.purge',
      { minDays: 30, reason: 'Owner closed org' },
      { actor: { type: 'system', component: 'operator' }, orgId: o.orgId },
    );
    const remaining = await adminPool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM ludy_hr.employee_journey_item WHERE org_id = $1`,
      [o.orgId],
    );
    expect(Number(remaining.rows[0]?.cnt ?? 0)).toBe(0);
  });

  it('persists custom anchorDate on create_from_template across re-reads and uses it for added suggested items (#13749)', async () => {
    const o = await setupOrg();

    // 1. Exit journey seeded with custom anchorDate while employee ended_on is still unset.
    await o.exec<HrJourneyCreateFromTemplateResult>(
      o.admin,
      'hr.journey.create_from_template',
      {
        employeeId: o.employeeId,
        journeyKind: 'exit',
        anchorDate: '2027-01-10',
        language: 'en',
      },
    );

    const exitRead = await o.query<HrJourneyListResult>(o.admin, 'hr.journey.list', {
      employeeId: o.employeeId,
      journeyKind: 'exit',
    });
    expect(exitRead.anchorDate).toBe('2027-01-10');
    const clearance = exitRead.items.find((i) => i.templateKey === 'exit_admin_clearance');
    expect(clearance?.dueOn).toBe('2027-01-24');

    // Employee still cannot read exit anchorDate before ended_on is set.
    const selfExit = await o.query<HrJourneyListResult>(o.member, 'hr.journey.self_list', {
      journeyKind: 'exit',
    });
    expect(selfExit.anchorDate).toBeNull();
    expect(selfExit.total).toBe(0);

    // Removing a template item and adding it back via add_item (without explicit dueOn)
    // computes dueOn from the persisted custom anchorDate + template offsetDays (14).
    await o.exec(o.admin, 'hr.journey.remove_item', { itemId: clearance!.id });
    const readdedClearance = await o.exec<HrJourneyItemView>(o.admin, 'hr.journey.add_item', {
      employeeId: o.employeeId,
      journeyKind: 'exit',
      milestone: 'exit',
      category: 'offboarding_admin',
      templateKey: 'exit_admin_clearance',
      title: 'Issue exit letter and complete statutory filings',
      ownerRole: 'hr',
      isSensitive: true,
    });
    expect(readdedClearance.dueOn).toBe('2027-01-24');

    // Removing another template item and re-seeding without anchorDate keeps the persisted custom anchorDate.
    const finalPay = exitRead.items.find((i) => i.templateKey === 'exit_final_pay_settle');
    await o.exec(o.admin, 'hr.journey.remove_item', { itemId: finalPay!.id });
    const reseed = await o.exec<HrJourneyCreateFromTemplateResult>(
      o.admin,
      'hr.journey.create_from_template',
      {
        employeeId: o.employeeId,
        journeyKind: 'exit',
        language: 'en',
      },
    );
    expect(reseed.insertedCount).toBe(1);
    const exitAfterReseed = await o.query<HrJourneyListResult>(o.admin, 'hr.journey.list', {
      employeeId: o.employeeId,
      journeyKind: 'exit',
    });
    expect(exitAfterReseed.anchorDate).toBe('2027-01-10');
    expect(
      exitAfterReseed.items.find((i) => i.templateKey === 'exit_final_pay_settle')?.dueOn,
    ).toBe('2027-01-17');

    // Re-seeding with a different anchorDate does NOT override the already-persisted custom anchorDate.
    const accessRevoke = exitAfterReseed.items.find((i) => i.templateKey === 'exit_access_revoke');
    await o.exec(o.admin, 'hr.journey.remove_item', { itemId: accessRevoke!.id });
    const reseedOverride = await o.exec<HrJourneyCreateFromTemplateResult>(
      o.admin,
      'hr.journey.create_from_template',
      {
        employeeId: o.employeeId,
        journeyKind: 'exit',
        anchorDate: '2027-02-01',
        language: 'en',
      },
    );
    expect(reseedOverride.insertedCount).toBe(1);
    const exitAfterOverride = await o.query<HrJourneyListResult>(o.admin, 'hr.journey.list', {
      employeeId: o.employeeId,
      journeyKind: 'exit',
    });
    expect(exitAfterOverride.anchorDate).toBe('2027-01-10');
    expect(
      exitAfterOverride.items.find((i) => i.templateKey === 'exit_access_revoke')?.dueOn,
    ).toBe('2027-01-10');

    // Direct tenant UPDATE attempting to change a non-null anchor_date fails with 42501.
    const guardClient = await adminPool.connect();
    let guardBroken = false;
    try {
      await guardClient.query('BEGIN');
      await guardClient.query(
        `SELECT ludy_kernel.ctx_write(jsonb_build_object(
          'v', 1, 'org', $1::uuid, 'actor', 'user', 'user', $2::uuid, 'role', 'admin',
          'le_scope', '["*"]'::jsonb, 'flags', '[]'::jsonb
        ))`,
        [o.orgId, o.admin],
      );
      await guardClient.query('SET LOCAL ROLE ludy_tenant');
      await expect(
        guardClient.query(
          `UPDATE ludy_hr.employee_journey_item SET anchor_date = '2027-03-01' WHERE org_id = $1 AND id = $2`,
          [o.orgId, exitAfterOverride.items[0]!.id],
        ),
      ).rejects.toMatchObject({ code: '42501' });
      await guardClient.query('ROLLBACK');
    } catch (err) {
      await guardClient.query('ROLLBACK').catch(() => {
        guardBroken = true;
      });
      throw err;
    } finally {
      guardClient.release(guardBroken);
    }

    // 1b. Partial journey seeded with NULL anchor_date, then seeded with custom anchorDate:
    //     backfills existing NULL rows so deleting the newly inserted item still preserves anchorDate.
    const partialOrg = await setupOrg();
    await partialOrg.exec<HrJourneyCreateFromTemplateResult>(
      partialOrg.admin,
      'hr.journey.create_from_template',
      {
        employeeId: partialOrg.employeeId,
        journeyKind: 'exit',
        language: 'en',
      },
    );
    const partialBefore = await partialOrg.query<HrJourneyListResult>(
      partialOrg.admin,
      'hr.journey.list',
      { employeeId: partialOrg.employeeId, journeyKind: 'exit' },
    );
    const removedBeforeCustom = partialBefore.items.find((i) => i.templateKey === 'exit_admin_clearance')!;
    await partialOrg.exec(partialOrg.admin, 'hr.journey.remove_item', { itemId: removedBeforeCustom.id });
    const partialReseed = await partialOrg.exec<HrJourneyCreateFromTemplateResult>(
      partialOrg.admin,
      'hr.journey.create_from_template',
      {
        employeeId: partialOrg.employeeId,
        journeyKind: 'exit',
        anchorDate: '2027-02-10',
        language: 'en',
      },
    );
    expect(partialReseed.insertedCount).toBe(1);
    const partialAfterSeed = await partialOrg.query<HrJourneyListResult>(
      partialOrg.admin,
      'hr.journey.list',
      { employeeId: partialOrg.employeeId, journeyKind: 'exit' },
    );
    const fifthItem = partialAfterSeed.items.find((i) => i.templateKey === 'exit_admin_clearance')!;
    expect(fifthItem.dueOn).toBe('2027-02-24');
    await partialOrg.exec(partialOrg.admin, 'hr.journey.remove_item', { itemId: fifthItem.id });
    const partialAfterDelete = await partialOrg.query<HrJourneyListResult>(
      partialOrg.admin,
      'hr.journey.list',
      { employeeId: partialOrg.employeeId, journeyKind: 'exit' },
    );
    expect(partialAfterDelete.total).toBe(4);
    expect(partialAfterDelete.anchorDate).toBe('2027-02-10');
    // Existing pending template rows that previously had due_on = NULL are backfilled too.
    expect(
      partialAfterDelete.items.find((i) => i.templateKey === 'exit_final_pay_settle')?.dueOn,
    ).toBe('2027-02-17');
    expect(
      partialAfterDelete.items.find((i) => i.templateKey === 'exit_knowledge_handover')?.dueOn,
    ).toBe('2027-02-10');

    // Pin intended contract: once a custom exit anchorDate is persisted, setting ended_on to a
    // different date keeps the custom anchorDate (matching existing items' dueOn) rather than
    // silently drifting between old and newly added items.
    await partialOrg.exec(partialOrg.owner, 'hr.payroll.employee.end', {
      employeeId: partialOrg.employeeId,
      endedOn: '2027-03-01',
    });
    const partialAfterEnd = await partialOrg.query<HrJourneyListResult>(
      partialOrg.admin,
      'hr.journey.list',
      { employeeId: partialOrg.employeeId, journeyKind: 'exit' },
    );
    expect(partialAfterEnd.anchorDate).toBe('2027-02-10');
    const partialSelfAfterEnd = await partialOrg.query<HrJourneyListResult>(
      partialOrg.member,
      'hr.journey.self_list',
      { journeyKind: 'exit' },
    );
    expect(partialSelfAfterEnd.anchorDate).toBe('2027-02-10');

    // 2. Onboarding journey seeded with custom anchorDate overriding effective_from ('2026-12-01').
    await o.exec<HrJourneyCreateFromTemplateResult>(
      o.admin,
      'hr.journey.create_from_template',
      {
        employeeId: o.employeeId,
        journeyKind: 'onboarding',
        anchorDate: '2026-12-15',
        language: 'vi',
      },
    );
    const onbAdmin = await o.query<HrJourneyListResult>(o.admin, 'hr.journey.list', {
      employeeId: o.employeeId,
      journeyKind: 'onboarding',
    });
    expect(onbAdmin.anchorDate).toBe('2026-12-15');
    const onbSelf = await o.query<HrJourneyListResult>(o.member, 'hr.journey.self_list', {
      journeyKind: 'onboarding',
    });
    expect(onbSelf.anchorDate).toBe('2026-12-15');

    const day30 = onbAdmin.items.find((i) => i.templateKey === 'onb_d30_training_basics');
    expect(day30?.dueOn).toBe('2027-01-14');
    await o.exec(o.admin, 'hr.journey.remove_item', { itemId: day30!.id });
    const readdedDay30 = await o.exec<HrJourneyItemView>(o.admin, 'hr.journey.add_item', {
      employeeId: o.employeeId,
      journeyKind: 'onboarding',
      milestone: 'day_30',
      category: 'training',
      templateKey: 'onb_d30_training_basics',
      title: 'Hoan thanh dao tao nghiep vu co ban',
      ownerRole: 'manager',
      isSensitive: false,
    });
    expect(readdedDay30.dueOn).toBe('2027-01-14');

    // Confirm default onboarding without custom anchorDate leaves DB anchor_date NULL.
    const defaultOrg = await setupOrg();
    await defaultOrg.exec<HrJourneyCreateFromTemplateResult>(
      defaultOrg.admin,
      'hr.journey.create_from_template',
      {
        employeeId: defaultOrg.employeeId,
        journeyKind: 'onboarding',
        language: 'vi',
      },
    );
    const nullCheck = await adminPool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt
         FROM ludy_hr.employee_journey_item
        WHERE org_id = $1 AND employee_id = $2 AND anchor_date IS NOT NULL`,
      [defaultOrg.orgId, defaultOrg.employeeId],
    );
    expect(Number(nullCheck.rows[0]?.cnt ?? 0)).toBe(0);
    const defaultOnb = await defaultOrg.query<HrJourneyListResult>(
      defaultOrg.admin,
      'hr.journey.list',
      { employeeId: defaultOrg.employeeId, journeyKind: 'onboarding' },
    );
    expect(defaultOnb.anchorDate).toBe('2026-12-01');
  });
});
