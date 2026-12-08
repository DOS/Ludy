// SPDX-License-Identifier: AGPL-3.0-only
// Stage 15 (S15-3, #7128): Strictly PDPL-safe link-only payslip publish chat notifications
// DB integration & PDPL-leak invariant tests on real PostgreSQL 17.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  HrPayslipChatNotifyResult,
  HrPayslipChatStatusResult,
  HrRunSheet,
  HrRunWritten,
  HrWritten,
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
import { runHrChatJob } from '../src/hr-chat-job.ts';
import { HrChatSaveBudget, HrChatTestBudget, saveHrChatChannel } from '../src/hr-chat-save.ts';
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

// Built from pieces so secret scanners never flag synthetic fixture values.
const TG_TOKEN = ['123456789', 'AAFakeTelegramTokenForStage15cTestOnly'].join(':');
const BANK_ACCOUNT = '001100001234';

suite('HR Stage 15C PDPL-safe payslip publish chat notifications (#7128)', () => {
  const dbName = `ludy_test_hr15c_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let workerDb: Db;
  let rt: Runtime;
  let workerRt: Runtime;

  const root = parseVaultKey(randomBytes(32).toString('base64'));
  const vault = new CredentialVault([root]);
  const subjectVault = new SubjectVault(vault.deriveKeys(SUBJECT_WRAP_INFO));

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

  const tgRequests: Array<{ url: string; body: string }> = [];
  const mockTelegramFetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const body = String(init?.body ?? '');
    tgRequests.push({ url: input, body });
    if (input.endsWith('/getMe')) {
      return new Response(
        JSON.stringify({ ok: true, result: { id: 1, is_bot: true, username: 'ludy_hr15c_bot' } }),
        { status: 200 },
      );
    }
    if (input.endsWith('/getChat')) {
      return new Response(
        JSON.stringify({ ok: true, result: { id: -1001234567890, type: 'supergroup', title: 'HR Payslip Bot' } }),
        { status: 200 },
      );
    }
    if (input.endsWith('/getChatMember')) {
      return new Response(
        JSON.stringify({ ok: true, result: { status: 'administrator', can_post_messages: true, can_send_messages: true } }),
        { status: 200 },
      );
    }
    return new Response(JSON.stringify({ ok: true, result: { message_id: 77 } }), { status: 200 });
  };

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
    workerDb = createDb(workerPool);

    const rtOpts = {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
      subjectVault,
      readAuditKey: randomBytes(32),
      stepUp: 'required' as const,
    };
    const defs = {
      commands: [...kernelCommands, ...hrCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries],
    };
    rt = new Runtime(createDb(appPool), rtOpts).register(defs);
    workerRt = new Runtime(workerDb, { manifests: TEST_MANIFESTS, subjectVault }).register(defs);
  }, 420_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    await adminPool?.end();
    if (!ADMIN) return;
    const rootPool = new pg.Client({ connectionString: ADMIN });
    await rootPool.connect();
    await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootPool.end();
  });

  it('enforces draft/RBAC gates, skips unconsented/revoked/ended/erased employees, dedupes, and sends strictly PDPL-safe link-only payloads', async () => {
    const tag = randomUUID().slice(0, 8);
    const db = createDb(appPool);
    const person = (role: string, name: string) =>
      upsertIdentity(db, {
        issuer: 'hr15c',
        subject: `${role}-${tag}`,
        email: `${role}-${tag}@hr15c.test`,
        name,
      });

    const owner = await person('owner', 'Chủ Doanh Nghiệp');
    const admin = await person('admin', 'Quản Trị Nhân Sự');
    const staffOptIn = await person('optin', 'Nguyễn Văn An');
    const staffNoConsent = await person('noconsent', 'Trần Thị Bình');
    const staffRevoked = await person('revoked', 'Lê Văn Cường');
    const staffEnded = await person('ended', 'Phạm Thị Dung');
    const staffErased = await person('erased', 'Hoàng Văn Em');
    const viewer = await person('viewer', 'Người Xem');

    const { orgId } = await createOrg(rt, asUser(owner), `Cty Stage 15C ${tag}`);
    const slug = (
      await adminPool.query<{ slug: string }>(`SELECT slug FROM ludy_kernel.tenant WHERE org_id = $1`, [orgId])
    ).rows[0]!.slug;

    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'member'), ($1, $5, 'member'), ($1, $6, 'member'), ($1, $7, 'member'), ($1, $8, 'viewer')`,
      [orgId, admin, staffOptIn, staffNoConsent, staffRevoked, staffEnded, staffErased, viewer],
    );

    const exec = <T>(userId: string, command: string, input: unknown, actor: UserActor = asUser(userId)) =>
      rt.execute<T>(command, input, { actor, orgId });
    const query = <T>(userId: string, q: string, input: unknown) =>
      rt.query<T>(q, input, { actor: asUser(userId), orgId });

    const addEmp = async (displayName: string, userId: string, wage: string) => {
      const { employeeId } = await exec<HrWritten>(
        owner,
        'hr.payroll.employee.add',
        {
          displayName,
          jobTitle: 'Kỹ sư phần mềm',
          bankCode: 'VCB',
          accountNumber: BANK_ACCOUNT,
          employment: { effectiveFrom: '2026-01-01', contractType: 'indefinite', region: 'I', baseWage: wage },
        },
        asMfa(owner),
      );
      await exec(owner, 'hr.payroll.employee.link_member', { employeeId, userId }, asMfa(owner));
      return employeeId as string;
    };

    const empOptIn = await addEmp('Nguyễn Văn An', staffOptIn, '25000000');
    await addEmp('Trần Thị Bình', staffNoConsent, '18000000');
    await addEmp('Lê Văn Cường', staffRevoked, '19000000');
    const empEnded = await addEmp('Phạm Thị Dung', staffEnded, '17000000');
    const empErased = await addEmp('Hoàng Văn Em', staffErased, '16000000');

    // Configure an enabled Telegram channel
    const tgChannel = await saveHrChatChannel(
      {
        runtime: rt,
        broker: vault,
        publicUrl: 'https://app.ludy.test',
        fetch: mockTelegramFetch,
        saves: new HrChatSaveBudget(100),
        tests: new HrChatTestBudget(100),
      },
      { orgId, orgSlug: slug, actor: asUser(owner), role: 'owner' },
      { kind: 'telegram', label: 'Bot Lương HR', botToken: TG_TOKEN, chatId: '-1001234567890' },
    );

    // Employee opt-in states:
    // - staffOptIn: active consented Telegram link (chat_id = 100001)
    // - staffRevoked: opted in then revoked
    // - staffEnded: active consented link, then employee ended before notify
    // - staffErased: active consented link, then employee erased before notify
    // - staffNoConsent: never opted in
    await exec(staffOptIn, 'hr.self.chat_link.save', {
      channelId: tgChannel.id,
      externalChatId: '100001',
      consentAccepted: true,
    });
    await exec(staffRevoked, 'hr.self.chat_link.save', {
      channelId: tgChannel.id,
      externalChatId: '100002',
      consentAccepted: true,
    });
    await exec(staffRevoked, 'hr.self.chat_link.revoke', { channelId: tgChannel.id });
    await exec(staffEnded, 'hr.self.chat_link.save', {
      channelId: tgChannel.id,
      externalChatId: '100003',
      consentAccepted: true,
    });
    await exec(staffErased, 'hr.self.chat_link.save', {
      channelId: tgChannel.id,
      externalChatId: '100004',
      consentAccepted: true,
    });

    // Open draft payroll run for 2026-12
    const opened = await exec<HrRunWritten>(owner, 'hr.payroll.run.open', { month: '2026-12' });

    // 1. Draft run and non-admin callers must be refused cleanly
    await expect(exec(owner, 'hr.payslip.chat_notify', { runId: opened.runId })).rejects.toMatchObject({
      code: 'HR_RUN_NOT_APPROVED',
      status: 409,
    });
    await expect(exec(owner, 'hr.payslip.chat_notify', { runId: randomUUID() })).rejects.toMatchObject({
      code: 'HR_RUN_NOT_FOUND',
      status: 404,
    });
    await expect(exec(staffOptIn, 'hr.payslip.chat_notify', { runId: opened.runId })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
    });
    await expect(exec(viewer, 'hr.payslip.chat_notify', { runId: opened.runId })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
    });
    await expect(query(staffOptIn, 'hr.payslip.chat_status', { runId: opened.runId })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
    });

    // Approve run
    const sheet = await query<HrRunSheet>(owner, 'hr.payroll.run.sheet', { runId: opened.runId });
    await exec(
      owner,
      'hr.payroll.run.approve',
      { runId: opened.runId, fingerprint: sheet.fingerprint, acceptFlags: true },
      asMfa(owner),
    );

    // End empEnded and erase empErased AFTER run approval (before chat_notify)
    await exec(
      owner,
      'hr.payroll.employee.end',
      { employeeId: empEnded, endedOn: '2026-12-20' },
      asMfa(owner),
    );
    await exec(
      owner,
      'hr.payroll.employee.end',
      { employeeId: empErased, endedOn: '2026-12-20' },
      asMfa(owner),
    );
    await adminPool.query(
      `UPDATE ludy_hr.payroll_employee SET ended_on = $1 WHERE org_id = $2 AND id = $3`,
      ['2010-01-01', orgId, empErased],
    );
    await exec(owner, 'hr.payroll.employee.erase', { employeeId: empErased }, asMfa(owner));

    // Verify readiness counts before notify
    const statusBefore = await query<HrPayslipChatStatusResult>(admin, 'hr.payslip.chat_status', {
      runId: opened.runId,
    });
    expect(statusBefore).toEqual({
      runId: opened.runId,
      month: '2026-12',
      runStatus: 'approved',
      enabledTelegramChannelsCount: 1,
      eligibleEmployeesCount: 3, // empOptIn, empNoConsent, empRevoked (ended & erased excluded)
      optedInCount: 1, // empOptIn only
      notifiedCount: 0,
    });

    // 2. Notify -> queues ONLY staffOptIn, dedupes on repeat call
    const notifyRes = await exec<HrPayslipChatNotifyResult>(admin, 'hr.payslip.chat_notify', {
      runId: opened.runId,
    });
    expect(notifyRes).toEqual({
      runId: opened.runId,
      month: '2026-12',
      enabledTelegramChannelsCount: 1,
      queuedCount: 1,
      deduplicatedCount: 0,
      skippedNoOptInCount: 2,
    });

    const notifyAgain = await exec<HrPayslipChatNotifyResult>(owner, 'hr.payslip.chat_notify', {
      runId: opened.runId,
    });
    expect(notifyAgain).toEqual({
      runId: opened.runId,
      month: '2026-12',
      enabledTelegramChannelsCount: 1,
      queuedCount: 0,
      deduplicatedCount: 1,
      skippedNoOptInCount: 2,
    });

    // 3. Inspect chat_delivery row directly in DB & run worker sweep
    const deliveries = (
      await adminPool.query<{
        id: string;
        kind: string;
        dedupe_key: string;
        deep_link_path: string;
        summary_meta: Record<string, unknown>;
        recipient_user_id: string;
        status: string;
      }>(
        `SELECT id, kind, dedupe_key, deep_link_path, summary_meta, recipient_user_id, status
         FROM ludy_hr.chat_delivery WHERE org_id = $1`,
        [orgId],
      )
    ).rows;
    expect(deliveries).toHaveLength(1);
    const d = deliveries[0]!;
    expect(d.kind).toBe('payslip_published');
    expect(d.dedupe_key).toBe(`payslip:${opened.runId}:${empOptIn}`);
    expect(d.deep_link_path).toBe(`/o/${slug}/hr/my?runId=${opened.runId}`);
    expect(d.recipient_user_id).toBe(staffOptIn);
    expect(d.status).toBe('queued');

    // Run worker sweep and verify outbound Telegram sendMessage payload
    tgRequests.length = 0;
    const sweep = await runHrChatSweep({
      runtime: workerRt,
      broker: vault,
      publicUrl: 'https://app.ludy.test',
      telegramFetch: mockTelegramFetch,
      workerDb,
    });
    expect(sweep.sent).toBe(1);
    const sendCall = tgRequests.find((r) => r.url.endsWith('/sendMessage'));
    expect(sendCall).toBeDefined();
    expect(sendCall!.body).toContain('"chat_id":"100001"');
    expect(sendCall!.body).toContain(`https://app.ludy.test/o/${slug}/hr/my?runId=${opened.runId}`);
    expect(sendCall!.body).toContain('inline_keyboard');

    // 4. PDPL leak invariant: read exact payroll figures from DB & assert ZERO leakage in summary_meta, Telegram body, or audit_event
    const lineRow = (
      await adminPool.query<{
        gross: string;
        net: string;
        pit: string;
        employee_insurance: string;
      }>(
        `SELECT gross::text, net::text, pit::text, employee_insurance::text
         FROM ludy_hr.payroll_line
         WHERE org_id = $1 AND run_id = $2 AND employee_id = $3 AND kind = 'pay'`,
        [orgId, opened.runId, empOptIn],
      )
    ).rows[0]!;

    const auditRows = (
      await adminPool.query<{ detail: unknown }>(
        `SELECT detail FROM ludy_kernel.audit_event
         WHERE org_id = $1 AND command = 'hr.payslip.chat_notify'`,
        [orgId],
      )
    ).rows;

    const inspectedPayload = [
      JSON.stringify(d.summary_meta),
      sendCall!.body,
      JSON.stringify(auditRows),
    ].join('\n');

    const forbiddenValues = [
      lineRow.gross,
      lineRow.net,
      lineRow.pit,
      lineRow.employee_insurance,
      '25000000',
      '25.000.000',
      '25,000,000',
      BANK_ACCOUNT,
      TG_TOKEN,
      'payslip.pdf',
      'Nguyễn Văn An',
      '100001', // external chat ID must not appear in summary_meta or audit_event
    ];
    for (const needle of forbiddenValues) {
      if (needle === '100001') {
        expect(JSON.stringify(d.summary_meta)).not.toContain(needle);
        expect(JSON.stringify(auditRows)).not.toContain(needle);
      } else if (needle && needle !== '0') {
        expect(inspectedPayload).not.toContain(needle);
      }
    }
    expect(inspectedPayload.toLowerCase()).not.toMatch(/lương|luong|salary|gross|net_pay|thuế|thue|tncn|bhxh|bhyt|bhtn|payslip\.pdf/);

    // 4b. Verify positive allowlist also permits 'paid' and 'closed' pay-run statuses
    for (const [month, targetStatus] of [
      ['2027-01', 'paid'],
      ['2027-02', 'closed'],
    ] as const) {
      const extraRun = await exec<HrRunWritten>(owner, 'hr.payroll.run.open', { month });
      await adminPool.query(
        `UPDATE ludy_hr.payroll_run
         SET status = $1, approved_by = $2, approved_at = now(), approval = '{}'::jsonb
         WHERE org_id = $3 AND id = $4`,
        [targetStatus, owner, orgId, extraRun.runId],
      );
      const extraRes = await exec<HrPayslipChatNotifyResult>(admin, 'hr.payslip.chat_notify', {
        runId: extraRun.runId,
      });
      expect(extraRes.queuedCount).toBe(1);
    }

    // 5. Disabled Telegram channel skips opt-in targets cleanly
    await exec(owner, 'hr.chat.channel_toggle', { channelId: tgChannel.id, enabled: false });
    const statusDisabled = await query<HrPayslipChatStatusResult>(owner, 'hr.payslip.chat_status', {
      runId: opened.runId,
    });
    expect(statusDisabled.enabledTelegramChannelsCount).toBe(0);
    expect(statusDisabled.optedInCount).toBe(0);

    // Also verify runHrChatJob skips if delivery was queued then channel disabled before worker runs
    const queuedWhileEnabled = await exec<{ deliveryId: string }>(owner, 'hr.chat.enqueue', {
      channelId: tgChannel.id,
      recipientUserId: staffOptIn,
      kind: 'payslip_published',
      dedupeKey: `payslip:${opened.runId}:disabled-check`,
      deepLinkPath: `/o/${slug}/hr/my?runId=${opened.runId}`,
      summaryMeta: { event: 'payslip_published', period: '2026-12' },
    }).catch((err: unknown) => err);
    expect(queuedWhileEnabled).toMatchObject({ code: 'HR_CHAT_CHANNEL_DISABLED' });

    // Confirm runHrChatJob skips a pre-queued row when channel was disabled afterward
    await exec(owner, 'hr.chat.channel_toggle', { channelId: tgChannel.id, enabled: true });
    const preQueued = await exec<{ deliveryId: string }>(owner, 'hr.chat.enqueue', {
      channelId: tgChannel.id,
      recipientUserId: staffOptIn,
      kind: 'payslip_published',
      dedupeKey: `payslip:${opened.runId}:disabled-worker-check`,
      deepLinkPath: `/o/${slug}/hr/my?runId=${opened.runId}`,
      summaryMeta: { event: 'payslip_published', period: '2026-12' },
    });
    await exec(owner, 'hr.chat.channel_toggle', { channelId: tgChannel.id, enabled: false });
    expect(
      await runHrChatJob(
        {
          runtime: workerRt,
          broker: vault,
          publicUrl: 'https://app.ludy.test',
          telegramFetch: mockTelegramFetch,
        },
        { orgId, id: preQueued.deliveryId },
      ),
    ).toBe('skipped');
  });
});
