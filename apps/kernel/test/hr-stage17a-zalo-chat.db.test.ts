// SPDX-License-Identifier: AGPL-3.0-only
// Stage 17A (#7794, S17-1): Zalo OA HR notifications DB, definer isolation, PDPL opt-in,
// worker delivery classification (-220, -32, timeout), credential reseal, and link-only tests.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  HR_CHAT_PROVIDER,
  type HrChatChannelListResult,
  type HrChatRemindersResult,
  type HrPayslipChatNotifyResult,
  type HrRunSheet,
  type HrRunWritten,
  type HrSelfChatLinkState,
  type HrWritten,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  parseVaultKey,
  type UserActor,
} from '@ludy/kernel-runtime';
import { hrCommands, hrQueries } from '@ludy/mod-hr';
import { resealCredentials } from '../src/credential-reseal.ts';
import { runHrChatJob, type HrChatJobDeps } from '../src/hr-chat-job.ts';
import {
  HrChatSaveBudget,
  HrChatTestBudget,
  saveHrChatChannel,
  testHrChatChannel,
  type HrChatDeps,
} from '../src/hr-chat-save.ts';
import { runHrChatSweep } from '../src/hr-chat-sweep.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

vi.mock('@ludy/l10n-vn', async (importOriginal) => {
  const real = await importOriginal<typeof import('@ludy/l10n-vn')>();
  return {
    ...real,
    PAYROLL_RULES: Object.freeze(
      real.PAYROLL_RULES.map((row) => Object.freeze({ ...row, status: 'confirmed' as const })),
    ),
  };
});

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

// Synthetic test-only fixtures built from parts so secret scanners stay quiet.
const ZALO_OA_TOKEN = ['zaloOaTestToken', 'Stage17aOnly', '000111222'].join('_');
const ZALO_OA_ID = '579745863508352884';
const ZALO_USER_ID = '1234567890123456789';

const parseVaultKeyEntry = (id: string, bytes: Buffer) => ({
  id,
  key: parseVaultKey(bytes.toString('base64')),
});

suite('HR Stage 17A Zalo OA HR chat notifications (#7794)', () => {
  const dbName = `ludy_test_hr17a_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let appPool: pg.Pool;
  let orgId = '';
  let orgSlug = '';
  let legalEntityId = '';
  let runtime: Runtime;
  let worker: Runtime;
  let workerDb: Db;
  const users: Record<string, string> = {};
  const employees: Record<string, string> = {};

  const keyA = parseVaultKeyEntry('hr17a-a', randomBytes(32));
  const keyB = parseVaultKeyEntry('hr17a-b', randomBytes(32));
  const vaultA = new CredentialVault([keyA.key]);
  const vaultRotated = new CredentialVault([keyB.key, keyA.key]);
  const vaultOnlyB = new CredentialVault([keyB.key]);
  const subjectVault = new SubjectVault(vaultA.deriveKeys(SUBJECT_WRAP_INFO));

  const asUser = (who: string): UserActor => ({
    type: 'user',
    userId: users[who] as string,
    aal: 'aal1',
    sessionId: randomUUID(),
  });
  const asMfa = (who: string): UserActor => ({
    type: 'user',
    userId: users[who] as string,
    aal: 'aal2',
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });
  const exec = <O = unknown>(who: string, name: string, input: unknown = {}, actor = asUser(who)) =>
    runtime.execute<O>(name, input, { actor, orgId });
  const query = <O = unknown>(who: string, name: string, input: unknown = {}) =>
    runtime.query<O>(name, input, { actor: asUser(who), orgId });

  async function withAdmin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }
  const sqlAdmin = <R extends pg.QueryResultRow = pg.QueryResultRow>(
    text: string,
    params: unknown[] = [],
  ) => withAdmin((c) => c.query<R>(text, params));

  let zaloNextAnswer: { status: number; body: unknown } | 'timeout' = {
    status: 200,
    body: { error: 0, message: 'Success', data: { message_id: 'zalo-msg-1' } },
  };
  const zaloRequests: Array<{ url: string; headers: Headers; body: string }> = [];

  const mockZaloFetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const headers = new Headers(init?.headers);
    const body = String(init?.body ?? '');
    zaloRequests.push({ url: input, headers, body });
    if (zaloNextAnswer === 'timeout') {
      throw new Error('ETIMEDOUT');
    }
    return new Response(JSON.stringify(zaloNextAnswer.body), {
      status: zaloNextAnswer.status,
      headers: { 'content-type': 'application/json' },
    });
  };

  const apiDeps = (over: Partial<HrChatDeps> = {}): HrChatDeps => ({
    runtime,
    broker: vaultA,
    publicUrl: 'https://app.ludy.test',
    saves: new HrChatSaveBudget(1000),
    tests: new HrChatTestBudget(1000),
    ...over,
  });

  const jobDeps = (over: Partial<HrChatJobDeps> = {}): HrChatJobDeps => ({
    runtime: worker,
    broker: vaultA,
    publicUrl: 'https://app.ludy.test',
    zaloFetch: mockZaloFetch,
    ...over,
  });

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const login = (user: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = user;
      u.password = password;
      return u.toString();
    };
    appPool = createPool({ connectionString: login('ludy_app', 'test-app-pw'), max: 6 });
    const workerPool = createPool({ connectionString: login('ludy_worker', 'test-worker-pw'), max: 4 });
    pools.push(appPool, workerPool);
    workerDb = createDb(workerPool);

    const defs = {
      commands: [...kernelCommands, ...hrCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries],
    };
    runtime = new Runtime(createDb(appPool), {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
      subjectVault,
      readAuditKey: randomBytes(32),
      stepUp: 'required',
    }).register(defs);
    worker = new Runtime(workerDb, { manifests: TEST_MANIFESTS, subjectVault }).register(defs);

    for (const key of ['owner', 'admin', 'member', 'unlinked', 'viewer']) {
      users[key] = await upsertIdentity(createDb(appPool), {
        issuer: 'hr17a',
        subject: key,
        email: `${key}@hr17a.test`,
        name: `User ${key}`,
      });
    }

    const created = await createOrg(runtime, asUser('owner'), 'Cong ty Zalo HR 17A');
    orgId = created.orgId;
    orgSlug = (
      await sqlAdmin<{ slug: string }>(`SELECT slug FROM ludy_kernel.tenant WHERE org_id = $1`, [orgId])
    ).rows[0]!.slug;

    await sqlAdmin(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'member'), ($1, $5, 'viewer')`,
      [orgId, users.admin, users.member, users.unlinked, users.viewer],
    );

    const leRow = await sqlAdmin<{ id: string }>(
      `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 LIMIT 1`,
      [orgId],
    );
    legalEntityId = leRow.rows[0]!.id;

    const ownerEmp = await exec<HrWritten>(
      'owner',
      'hr.payroll.employee.add',
      {
        displayName: 'Chu Doanh Nghiep',
        jobTitle: 'Giam doc',
        employment: { effectiveFrom: '2026-01-01', contractType: 'indefinite', region: 'I', baseWage: '30000000' },
      },
      asMfa('owner'),
    );
    await exec('owner', 'hr.payroll.employee.link_member', { employeeId: ownerEmp.employeeId, userId: users.owner }, asMfa('owner'));
    employees.owner = ownerEmp.employeeId as string;

    const memberEmp = await exec<HrWritten>(
      'owner',
      'hr.payroll.employee.add',
      {
        displayName: 'Nguyen Nhan Vien',
        jobTitle: 'Ky su phan mem',
        bankCode: 'VCB',
        accountNumber: '001100009999',
        employment: { effectiveFrom: '2026-01-01', contractType: 'indefinite', region: 'I', baseWage: '22000000' },
      },
      asMfa('owner'),
    );
    await exec('owner', 'hr.payroll.employee.link_member', { employeeId: memberEmp.employeeId, userId: users.member }, asMfa('owner'));
    employees.member = memberEmp.employeeId as string;
  }, 420_000);

  beforeEach(async () => {
    zaloRequests.length = 0;
    zaloNextAnswer = {
      status: 200,
      body: { error: 0, message: 'Success', data: { message_id: 'zalo-msg-1' } },
    };
    await sqlAdmin('DELETE FROM ludy_hr.chat_channel WHERE org_id = $1', [orgId]);
    await sqlAdmin('DELETE FROM ludy_hr.payroll_run WHERE org_id = $1', [orgId]);
    await sqlAdmin(
      `UPDATE ludy_kernel.tenant SET apps_off = ARRAY[]::text[], apps_version = apps_version + 1 WHERE org_id = $1`,
      [orgId],
    );
  });

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('saves, toggles, deletes zalo_oa channels, seals tokens in definer-only chat_channel_target, and reseals across key rotation', async () => {
    // Member/viewer cannot save or read channels
    await expect(
      saveHrChatChannel(
        apiDeps(),
        { orgId, orgSlug, actor: asUser('member'), role: 'member' },
        { kind: 'zalo_oa', label: 'Forbidden Zalo', oaAccessToken: ZALO_OA_TOKEN, oaId: ZALO_OA_ID },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    const saved = await saveHrChatChannel(
      apiDeps(),
      { orgId, orgSlug, actor: asUser('owner'), role: 'owner' },
      { kind: 'zalo_oa', label: 'Zalo OA Cong ty', oaAccessToken: ZALO_OA_TOKEN, oaId: ZALO_OA_ID },
    );
    expect(saved.kind).toBe('zalo_oa');
    expect(saved.label).toBe('Zalo OA Cong ty');
    expect(saved.enabled).toBe(true);

    // Token is never exposed via hr.chat.channels
    const listed = await query<HrChatChannelListResult>('owner', 'hr.chat.channels');
    expect(listed.channels).toHaveLength(1);
    expect(JSON.stringify(listed)).not.toContain(ZALO_OA_TOKEN);

    // Non-definer ludy_app role cannot read chat_channel_target directly, and member/MCP cannot call hr.chat.target
    await expect(
      appPool.query(`SELECT envelope FROM ludy_hr.chat_channel_target WHERE org_id = $1`, [orgId]),
    ).rejects.toThrow(/permission denied/i);
    await expect(
      query('member', 'hr.chat.target', { channelId: saved.id }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      runtime.query(
        'hr.chat.channels',
        {},
        { actor: { type: 'user', userId: users.owner!, aal: 'aal1', verified: { kind: 'mcp_token' } } as unknown as UserActor, orgId },
      ),
    ).rejects.toThrow();

    // Reseal rotates envelope from keyA to keyB preserving oaAccessToken + oaId
    const resealRes = await resealCredentials({ runtime: worker, broker: vaultRotated, workerDb });
    expect(resealRes.resealed).toBeGreaterThanOrEqual(1);
    const targetRes = await worker.query<{ keyId: string; envelope: string } | null>(
      'hr.chat.target',
      { channelId: saved.id },
      { actor: { type: 'system', component: 'hr.chat.reseal' }, orgId },
    );
    expect(targetRes).not.toBeNull();
    expect(targetRes!.keyId).toBe(keyB.key.id);
    const opened = JSON.parse(
      vaultOnlyB.open(
        { keyId: targetRes!.keyId, envelope: Buffer.from(targetRes!.envelope, 'base64') },
        { orgId, provider: HR_CHAT_PROVIDER, externalAccountId: saved.id },
      ),
    ) as { kind: string; oaAccessToken: string; oaId?: string };
    expect(opened).toEqual({ kind: 'zalo_oa', oaAccessToken: ZALO_OA_TOKEN, oaId: ZALO_OA_ID });

    // Toggle and remove channel
    const disabled = await exec<{ enabled: boolean }>('admin', 'hr.chat.channel_toggle', {
      channelId: saved.id,
      enabled: false,
    });
    expect(disabled.enabled).toBe(false);

    const removed = await exec<{ removed: boolean }>('owner', 'hr.chat.channel_remove', {
      channelId: saved.id,
    });
    expect(removed.removed).toBe(true);
    const afterRemove = await query<HrChatChannelListResult>('owner', 'hr.chat.channels');
    expect(afterRemove.channels).toHaveLength(0);
  });

  it('supports employee /hr/my Zalo OA opt-in with PDPL consent, enforces consent & revocation, and notifies payslip/reminders', async () => {
    const zaloCh = await saveHrChatChannel(
      apiDeps(),
      { orgId, orgSlug, actor: asUser('owner'), role: 'owner' },
      { kind: 'zalo_oa', label: 'Zalo OA Nhan su', oaAccessToken: ZALO_OA_TOKEN, oaId: ZALO_OA_ID },
    );

    // Unlinked member is blocked
    await expect(
      exec('unlinked', 'hr.self.chat_link.save', {
        channelId: zaloCh.id,
        externalChatId: ZALO_USER_ID,
        consentAccepted: true,
      }),
    ).rejects.toMatchObject({ code: 'HR_SELF_NOT_LINKED' });

    // Linked employee sees enabled zalo_oa channel via chat_channel_select RLS and opts in
    const stateBefore = await query<HrSelfChatLinkState>('member', 'hr.self.chat_link.get');
    expect(stateBefore.linkedEmployee).toBe(true);
    expect(stateBefore.channels).toEqual([
      { id: zaloCh.id, label: 'Zalo OA Nhan su', kind: 'zalo_oa' },
    ]);

    const linked = await exec<HrSelfChatLinkState>('member', 'hr.self.chat_link.save', {
      channelId: zaloCh.id,
      externalChatId: ZALO_USER_ID,
      consentAccepted: true,
    });
    expect(linked.activeLink).toMatchObject({
      channelId: zaloCh.id,
      kind: 'zalo_oa',
      externalChatId: ZALO_USER_ID,
    });

    // Test delivery requires owner/admin self-link on zalo_oa
    await expect(
      testHrChatChannel(
        apiDeps(),
        { orgId, orgSlug, actor: asUser('owner'), role: 'owner' },
        { channelId: zaloCh.id },
      ),
    ).rejects.toMatchObject({ code: 'HR_CHAT_ZALO_TEST_REQUIRES_LINK' });

    // Delivery without recipientUserId on zalo_oa skips cleanly (HR_CHAT_RECIPIENT_REQUIRED)
    const noRecipient = await exec<{ deliveryId: string }>('owner', 'hr.chat.enqueue', {
      channelId: zaloCh.id,
      recipientUserId: null,
      kind: 'test',
      dedupeKey: 'zalo-no-recipient',
      deepLinkPath: `/o/${orgSlug}/hr/my`,
      summaryMeta: { title: 'Test without recipient' },
    });
    expect(await runHrChatJob(jobDeps(), { orgId, id: noRecipient.deliveryId })).toBe('skipped');
    const skippedRow = await sqlAdmin<{ status: string; last_error_code: string | null }>(
      `SELECT status, last_error_code FROM ludy_hr.chat_delivery WHERE org_id = $1 AND id = $2`,
      [orgId, noRecipient.deliveryId],
    );
    expect(skippedRow.rows[0]).toEqual({ status: 'skipped', last_error_code: 'HR_CHAT_RECIPIENT_REQUIRED' });

    // Reminders run enqueues attendance reminder for opted-in Zalo employee and skips org-wide fallback on zalo_oa
    const remRes = await exec<HrChatRemindersResult>('owner', 'hr.chat.reminders_run', {
      atIso: '2026-12-07T03:00:00.000Z',
      workweek: 'mon_sat',
    });
    expect(remRes.attendanceQueued).toBe(1);
    expect(remRes.approvalDigestQueued).toBe(0);

    // Payslip chat notify enqueues link-only notification for opted-in Zalo employee
    const run = await exec<HrRunWritten>(
      'owner',
      'hr.payroll.run.open',
      { legalEntityId, month: '2026-12' },
      asMfa('owner'),
    );
    const sheet = await query<HrRunSheet>('owner', 'hr.payroll.run.sheet', { runId: run.runId });
    await exec(
      'owner',
      'hr.payroll.run.approve',
      { runId: run.runId, fingerprint: sheet.fingerprint, acceptFlags: true },
      asMfa('owner'),
    );

    const notifyRes = await exec<HrPayslipChatNotifyResult>('owner', 'hr.payslip.chat_notify', {
      runId: run.runId,
    });
    expect(notifyRes.enabledTelegramChannelsCount).toBe(1);
    expect(notifyRes.queuedCount).toBe(1);

    // Sweep delivers both queued Zalo OA messages with link-only text (zero salary/bank PII)
    const sweep1 = await runHrChatSweep({ ...jobDeps(), workerDb });
    expect(sweep1.sent).toBe(2);
    expect(zaloRequests).toHaveLength(2);
    for (const req of zaloRequests) {
      expect(req.url).toBe('https://openapi.zalo.me/v3.0/oa/message/cs');
      expect(req.headers.get('access_token')).toBe(ZALO_OA_TOKEN);
      const payload = JSON.parse(req.body) as { recipient: { user_id: string }; message: { text: string } };
      expect(payload.recipient.user_id).toBe(ZALO_USER_ID);
      expect(payload.message.text).toContain(`https://app.ludy.test/o/${orgSlug}/hr/`);
      expect(payload.message.text).not.toContain('22000000');
      expect(payload.message.text).not.toContain('001100009999');
    }

    // Revoking consent stops subsequent delivery cleanly
    const revoked = await exec<HrSelfChatLinkState>('member', 'hr.self.chat_link.revoke', {
      channelId: zaloCh.id,
    });
    expect(revoked.activeLink).toBeNull();
    const afterRevoke = await exec<{ deliveryId: string }>('owner', 'hr.chat.enqueue', {
      channelId: zaloCh.id,
      recipientUserId: users.member,
      kind: 'payslip_published',
      dedupeKey: 'zalo-after-revoke',
      deepLinkPath: `/o/${orgSlug}/hr/my`,
      summaryMeta: { title: 'Cap nhat moi' },
    });
    zaloRequests.length = 0;
    expect(await runHrChatJob(jobDeps(), { orgId, id: afterRevoke.deliveryId })).toBe('skipped');
    expect(zaloRequests).toHaveLength(0);
  });

  it('classifies Zalo OA -220 token error, -32 rate limit, and ambiguous timeouts cleanly without unsafe retries', async () => {
    const zaloCh = await saveHrChatChannel(
      apiDeps(),
      { orgId, orgSlug, actor: asUser('owner'), role: 'owner' },
      { kind: 'zalo_oa', label: 'Zalo Error Classification', oaAccessToken: ZALO_OA_TOKEN },
    );
    await exec<HrSelfChatLinkState>('member', 'hr.self.chat_link.save', {
      channelId: zaloCh.id,
      externalChatId: ZALO_USER_ID,
      consentAccepted: true,
    });

    // 1. -220 token expired/removed -> failed, ZALO_TOKEN_REFUSED, nextAttemptAt = null (no retry)
    zaloNextAnswer = { status: 200, body: { error: -220, message: 'access_token is expired or removed' } };
    const dToken = await exec<{ deliveryId: string }>('owner', 'hr.chat.enqueue', {
      channelId: zaloCh.id,
      recipientUserId: users.member,
      kind: 'approval_pending',
      dedupeKey: 'zalo-err-220',
      deepLinkPath: `/o/${orgSlug}/hr/my`,
      summaryMeta: { title: 'Co don can duyet' },
    });
    expect(await runHrChatJob(jobDeps(), { orgId, id: dToken.deliveryId })).toBe('failed');
    const row220 = await sqlAdmin<{ status: string; last_error_code: string | null; next_attempt_at: Date | null }>(
      `SELECT status, last_error_code, next_attempt_at FROM ludy_hr.chat_delivery WHERE org_id = $1 AND id = $2`,
      [orgId, dToken.deliveryId],
    );
    expect(row220.rows[0]).toEqual({ status: 'failed', last_error_code: 'ZALO_TOKEN_REFUSED', next_attempt_at: null });

    // 2. -32 rate limit -> failed, ZALO_RATE_LIMITED, nextAttemptAt scheduled for retry
    zaloNextAnswer = { status: 200, body: { error: -32, message: 'Rate limit exceeded' } };
    const dRate = await exec<{ deliveryId: string }>('owner', 'hr.chat.enqueue', {
      channelId: zaloCh.id,
      recipientUserId: users.member,
      kind: 'approval_pending',
      dedupeKey: 'zalo-err-32',
      deepLinkPath: `/o/${orgSlug}/hr/my`,
      summaryMeta: { title: 'Co don can duyet' },
    });
    expect(await runHrChatJob(jobDeps(), { orgId, id: dRate.deliveryId })).toBe('failed');
    const row32 = await sqlAdmin<{ status: string; last_error_code: string | null; next_attempt_at: Date | null }>(
      `SELECT status, last_error_code, next_attempt_at FROM ludy_hr.chat_delivery WHERE org_id = $1 AND id = $2`,
      [orgId, dRate.deliveryId],
    );
    expect(row32.rows[0]?.status).toBe('failed');
    expect(row32.rows[0]?.last_error_code).toBe('ZALO_RATE_LIMITED');
    expect(row32.rows[0]?.next_attempt_at).not.toBeNull();

    // 3. Network timeout -> ambiguous, ZALO_NO_ANSWER, never retried by subsequent sweeps
    zaloNextAnswer = 'timeout';
    const dTimeout = await exec<{ deliveryId: string }>('owner', 'hr.chat.enqueue', {
      channelId: zaloCh.id,
      recipientUserId: users.member,
      kind: 'approval_pending',
      dedupeKey: 'zalo-err-timeout',
      deepLinkPath: `/o/${orgSlug}/hr/my`,
      summaryMeta: { title: 'Co don can duyet' },
    });
    expect(await runHrChatJob(jobDeps(), { orgId, id: dTimeout.deliveryId })).toBe('ambiguous');
    zaloNextAnswer = { status: 200, body: { error: 0, message: 'Success', data: { message_id: 'late' } } };
    const openRows = await sqlAdmin<{ id: string }>(
      `SELECT id FROM ludy_hr.chat_delivery_open(50) WHERE org_id = $1 AND id = $2`,
      [orgId, dTimeout.deliveryId],
    );
    expect(openRows.rows).toHaveLength(0);
    const rowTimeout = await sqlAdmin<{ status: string; last_error_code: string | null; attempts: number }>(
      `SELECT status, last_error_code, attempts FROM ludy_hr.chat_delivery WHERE org_id = $1 AND id = $2`,
      [orgId, dTimeout.deliveryId],
    );
    expect(rowTimeout.rows[0]).toEqual({ status: 'ambiguous', last_error_code: 'ZALO_NO_ANSWER', attempts: 1 });
  });
});
