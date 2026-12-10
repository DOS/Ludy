// SPDX-License-Identifier: AGPL-3.0-only
// Stage 17C PostgreSQL 17 DB integration tests (#7796, S17-3):
// Metered & pseudonymized Ly coworker (`hr.preboarding_readiness` / `hr.preboarding.ai_readiness`)
// verifying tenant/legal-entity isolation, RBAC 403 for member/viewer, AI-off deterministic fallback,
// metered AI-on zero-PII prompt guarantee, bounded counts, and PII-free audit rows.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { metered, runPreboardingReadiness } from '@ludy/agent';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  HrPreboardingAiReadinessResult,
  HrPreboardingInviteCreated,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  parseVaultKey,
  type BlobStore,
} from '@ludy/kernel-runtime';
import { hrCommands, hrQueries, type HrPreboardingAiSource } from '@ludy/mod-hr';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import type { AuthUser } from '../src/auth.ts';
import { ConcurrencyLimiter } from '../src/concurrency.ts';
import { loadConfig } from '../src/config.ts';
import {
  checkHrPreboardingWithLy,
  hrPreboardingAi,
  type HrPreboardingAiPorts,
} from '../src/hr-preboarding-ai.ts';
import { createHttpApp } from '../src/http.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const NOOP_STORE: BlobStore = {
  put: async () => 'gen-0',
  get: async () => new Uint8Array(),
  delete: async () => {},
};

suite('HR Stage 17C Ly pre-boarding readiness AI (#7796 S17-3)', () => {
  const dbName = `ludy_test_hr17c_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let rt: Runtime;

  const root = parseVaultKey(randomBytes(32).toString('base64'));
  const broker = new CredentialVault([root]);
  const subjectVault = new SubjectVault(broker.deriveKeys(SUBJECT_WRAP_INFO));

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal1' as const,
    sessionId: randomUUID(),
  });

  async function setupOrg() {
    const tag = randomUUID().slice(0, 8);
    const db = createDb(appPool);
    const person = (role: string, name: string) =>
      upsertIdentity(db, {
        issuer: 'hr17c',
        subject: `${role}-${tag}`,
        email: `${role}-${tag}@hr17c.test`,
        name,
      });

    const owner = await person('owner', 'Chu Doanh Nghiep 17C');
    const admin = await person('admin', 'Quan Tri Nhan Su 17C');
    const member = await person('member', 'Nhan Vien 17C');
    const viewer = await person('viewer', 'Nguoi Xem 17C');

    const { orgId, slug } = await createOrg(rt, asUser(owner), `Cty Stage 17C ${tag}`);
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

    return { orgId, slug, owner, admin, member, viewer, exec, query };
  }

  function makeHttp(o: Awaited<ReturnType<typeof setupOrg>>) {
    const nowS = Math.floor(Date.now() / 1000);
    const users = new Map<string, AuthUser>(
      [o.owner, o.admin, o.member, o.viewer].map((id) => [
        id,
        { userId: id, email: '', name: null, aal: 'aal2' as const, sessionId: randomUUID(), mfaAt: nowS },
      ]),
    );
    return createHttpApp({
      exports: new ConcurrencyLimiter({ total: 2, perKey: 2 }),
      config: loadConfig({
        DATABASE_URL: appUrl,
        AUTH_JWT_SECRET: 'test-only-jwt-secret-for-hr-stage17c-7796',
        AUTH_ISSUER: 'test-auth',
        WEB_DIST: '/nonexistent',
        EXPORT_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
      }),
      runtime: rt,
      store: NOOP_STORE,
      broker,
      billing: {
        entitlements: async () => ['full'],
      },
      authenticate: async (header) => {
        const token = String(header ?? '').replace('Bearer ', '');
        const user = users.get(token);
        if (!user) throw new Error('unauthenticated');
        return user;
      },
      sessionStatus: createSessionStatusSource('off'),
    });
  }

  beforeAll(async () => {
    const rootPool = new pg.Pool({ connectionString: ADMIN });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'app_pw' });

    const appUrlObj = new URL(adminUrl);
    appUrlObj.username = 'ludy_app';
    appUrlObj.password = 'app_pw';
    appUrl = appUrlObj.toString();

    adminPool = createPool({ connectionString: adminUrl, max: 2, resetOnRelease: false });
    appPool = createPool({ connectionString: appUrl, max: 4 });

    rt = new Runtime(createDb(appPool), {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
      subjectVault,
      readAuditKey: randomBytes(32),
      stepUp: 'required',
    }).register({
      commands: [...kernelCommands, ...hrCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries],
    });
  }, 120_000);

  afterAll(async () => {
    await Promise.all([adminPool?.end(), appPool?.end()]);
    if (!ADMIN) return;
    const rootPool = new pg.Pool({ connectionString: ADMIN });
    await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootPool.end();
  });

  it('enforces RBAC, org_id isolation, AI-off fallback, and zero-PII metered readiness prompt', async () => {
    const o = await setupOrg();
    const otherOrg = await setupOrg();
    const http = makeHttp(o);

    // Create two invites in org 1:
    // 1) Submitted invite with CCCD + bank + PDPL consent (ready to approve)
    const invite1 = await o.exec<HrPreboardingInviteCreated>(o.admin, 'hr.preboarding.invite.create', {
      displayName: 'Nguyễn Thị Sẵn Sàng',
      email: 'sansang@hr17c.test',
      expectedStartDate: '2026-12-12',
    });
    const submitRes = await http.request('/api/hr/preboarding/submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token: invite1.token,
        pdplConsentAccepted: true,
        displayName: 'Nguyễn Thị Sẵn Sàng',
        email: 'sansang@hr17c.test',
        phone: '0901234567',
        address: '45 Hai Bà Trưng, Quận 1',
        birthDate: '1994-05-10',
        nationalId: '079094000111',
        taxCode: '8234567111',
        insuranceNumber: '7909400111',
        bankCode: 'VCB',
        bankAccount: '007100999111',
        dependents: [{ fullName: 'Nguyễn Bé Con', relationship: 'child', birthDate: '2021-01-01' }],
      }),
    });
    expect(submitRes.status).toBe(200);

    // 2) Pending invite expiring within 24 hours
    await o.exec<HrPreboardingInviteCreated>(o.admin, 'hr.preboarding.invite.create', {
      displayName: 'Trần Văn Sắp Hết Hạn',
      email: 'hethan@hr17c.test',
      expiresInHours: 12,
    });

    // Invite in otherOrg must NEVER leak into org 1 readiness
    await otherOrg.exec<HrPreboardingInviteCreated>(otherOrg.admin, 'hr.preboarding.invite.create', {
      displayName: 'Ứng Viên Tổ Chức Khác',
    });

    // RBAC: member and viewer are forbidden from reading source or recording audit
    await expect(
      o.query(o.member, 'hr.preboarding.ai_readiness_source', { language: 'vi' }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      o.query(o.viewer, 'hr.preboarding.ai_readiness_source', { language: 'vi' }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      o.exec(o.member, 'hr.preboarding.ai_readiness', {
        aiStatus: 'off',
        totalInvites: 0,
        readyToApproveCount: 0,
        submittedIncompleteCount: 0,
        missingCccdCount: 0,
        missingTaxIdCount: 0,
        missingBankCount: 0,
        missingConsentCount: 0,
        expiresSoonCount: 0,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    const ports: HrPreboardingAiPorts = {
      readSource: (ask) => o.query<HrPreboardingAiSource>(o.admin, 'hr.preboarding.ai_readiness_source', ask),
      recordAudit: (auditInput) => o.exec(o.admin, 'hr.preboarding.ai_readiness', auditInput),
      isAiStopped: async () => false,
    };

    const source = await ports.readSource({ language: 'vi' });
    expect(source.counts.totalInvites).toBe(2);
    expect(source.counts.totalMatchingInvites).toBe(2);
    expect(source.counts.readyToApproveCount).toBe(1);
    expect(source.counts.pendingCount).toBe(1);
    expect(source.counts.expiresSoonCount).toBe(1);
    expect(source.invites.some((i) => i.displayName === 'Ứng Viên Tổ Chức Khác')).toBe(false);
    expect(source.invites[0]!.alias).toBe('C1');
    expect(source.invites[0]!.readyToApprove).toBe(true);
    expect(source.invites[0]!.displayName).toBe('Nguyễn Thị Sẵn Sàng');
    expect(source.forbiddenNames).toContain('Nguyễn Thị Sẵn Sàng');
    expect(source.forbiddenNames).toContain('Nguyễn Bé Con');
    expect(source.forbiddenNames).toContain('0901234567');

    // AI-off deterministic fallback
    const offResult: HrPreboardingAiReadinessResult = await checkHrPreboardingWithLy(
      hrPreboardingAi(null, new DraftBudget()),
      ports,
      rt,
      o.orgId,
      asUser(o.admin),
      { language: 'vi' },
      { admit: async () => {}, record: async () => {} },
    );
    expect(offResult.status).toBe('off');
    expect(offResult.usedAi).toBe(false);
    expect(offResult.tainted).toBe(true);
    expect(offResult.readyToApproveCount).toBe(1);
    expect(offResult.totalCount).toBe(2);
    expect(offResult.summary).toContain('1 sẵn sàng HR duyệt');
    expect(offResult.nextActions.length).toBeGreaterThan(0);

    // Metered AI-on check: verify zero PII reaches prompt
    let capturedPrompt = '';
    const onResult: HrPreboardingAiReadinessResult = await checkHrPreboardingWithLy(
      hrPreboardingAi(
        {
          hrPreboardingReadiness: async (promptInput, opts) =>
            runPreboardingReadiness(promptInput, {
              ...opts,
              generate: async ({ prompt }) =>
                metered('hr.preboarding_readiness', async () => {
                  capturedPrompt = prompt;
                  return {
                    output: {
                      summary: 'Hiện có 2 lời mời tiếp nhận: 1 hồ sơ sẵn sàng duyệt và 1 liên kết sắp hết hạn.',
                      highlights: ['C1 đã đủ thông tin để HR xem và duyệt.', 'C2 sắp hết hạn trong 48 giờ.'],
                      nextActions: ['HR mở xem thông tin C1 bằng MFA và duyệt tạo nhân viên.'],
                    },
                    usage: { inputTokens: 80, outputTokens: 35 },
                  };
                }),
            }),
        },
        new DraftBudget(),
      ),
      ports,
      rt,
      o.orgId,
      asUser(o.admin),
      { language: 'vi' },
      { admit: async () => {}, record: async () => {} },
    );
    expect(onResult.status).toBe('used');
    expect(onResult.usedAi).toBe(true);
    expect(capturedPrompt).toContain('C1 | status=submitted');
    expect(capturedPrompt).not.toContain('Nguyễn Thị Sẵn Sàng');
    expect(capturedPrompt).not.toContain('Trần Văn Sắp Hết Hạn');
    expect(capturedPrompt).not.toContain('sansang@hr17c.test');
    expect(capturedPrompt).not.toContain('0901234567');
    expect(capturedPrompt).not.toContain('079094000111');
    expect(capturedPrompt).not.toContain('8234567111');
    expect(capturedPrompt).not.toContain('7909400111');
    expect(capturedPrompt).not.toContain('007100999111');
    expect(capturedPrompt).not.toContain('Nguyễn Bé Con');
    expect(capturedPrompt).not.toContain('1994-05-10');

    // Audit rows contain counts/status only, never PII
    const auditRows = await adminPool.query<{ detail: string }>(
      `SELECT detail::text AS detail
         FROM ludy_kernel.audit_event
        WHERE org_id = $1 AND command = 'hr.preboarding.ai_readiness' AND outcome = 'ok'
        ORDER BY id`,
      [o.orgId],
    );
    expect(auditRows.rows.length).toBe(2);
    for (const row of auditRows.rows) {
      expect(row.detail).not.toContain('Nguyễn Thị Sẵn Sàng');
      expect(row.detail).not.toContain('079094000111');
      expect(row.detail).toContain('readyToApproveCount');
    }
  });
});
