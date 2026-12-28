// SPDX-License-Identifier: AGPL-3.0-only
// Stage 15 (S15-1, #7126): HR chat notifications DB, security, sealing, worker sweep/job, and self-service tests.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  HR_CHAT_PROVIDER,
  type HrChatChannelListResult,
  type HrSelfChatLinkState,
} from '@ludy/kernel-contract';
import { CredentialVault, Runtime, parseVaultKey } from '@ludy/kernel-runtime';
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
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

// Built from pieces so secret scanners never flag synthetic fixture values.
const TG_TOKEN = ['123456789', 'AAFakeTelegramTokenForStage15TestOnly'].join(':');
const SLACK_PATH = ['services', 'T0000000A', 'B0000000B', 'stage15testsecretxyz'].join('/');
const SLACK_URL = `https://hooks.slack.com/${SLACK_PATH}`;

const parseVaultKeyEntry = (id: string, bytes: Buffer) => ({
  id,
  key: parseVaultKey(bytes.toString('base64')),
});

suite('HR Stage 15 chat notifications (Telegram & Slack, CredentialBroker, PDPL opt-in)', () => {
  const dbName = `ludy_test_hr15_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let orgId = '';
  let legalEntityId = '';
  let runtime: Runtime;
  let worker: Runtime;
  let workerDb: Db;
  const users: Record<string, string> = {};

  const keyA = parseVaultKeyEntry('hr15-a', randomBytes(32));
  const keyB = parseVaultKeyEntry('hr15-b', randomBytes(32));
  const vaultA = new CredentialVault([keyA.key]);
  const vaultRotated = new CredentialVault([keyB.key, keyA.key]);
  const vaultOnlyB = new CredentialVault([keyB.key]);

  const asUser = (who: string) => ({ type: 'user' as const, userId: users[who] as string, aal: 'aal1' as const });
  const exec = <O = unknown>(who: string, name: string, input: unknown = {}) =>
    runtime.execute<O>(name, input, { actor: asUser(who), orgId });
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

  let tgNextStatus = 200;
  let slackNextStatus: number | 'timeout' = 200;
  const tgRequests: Array<{ url: string; body: string }> = [];
  const slackRequests: Array<{ url: string; body: string }> = [];

  const mockTelegramFetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const body = String(init?.body ?? '');
    tgRequests.push({ url: input, body });
    if (input.endsWith('/getMe')) {
      return new Response(JSON.stringify({ ok: true, result: { id: 1, is_bot: true, username: 'ludy_hr_test_bot' } }), { status: 200 });
    }
    if (input.endsWith('/getChat')) {
      return new Response(JSON.stringify({ ok: true, result: { id: -1001234567890, type: 'supergroup', title: 'Nhom duyet HR' } }), { status: 200 });
    }
    if (input.endsWith('/getChatMember')) {
      return new Response(
        JSON.stringify({ ok: true, result: { status: 'administrator', can_post_messages: true, can_send_messages: true } }),
        { status: 200 },
      );
    }
    if (tgNextStatus >= 400) {
      return new Response(JSON.stringify({ ok: false, error_code: tgNextStatus, description: 'mock error' }), { status: tgNextStatus });
    }
    return new Response(JSON.stringify({ ok: true, result: { message_id: 99 } }), { status: 200 });
  };

  const mockSlackFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const body = String(init?.body ?? '');
    slackRequests.push({ url, body });
    if (slackNextStatus === 'timeout') {
      throw new Error('ETIMEDOUT');
    }
    return new Response('ok', { status: slackNextStatus });
  };

  const apiDeps = (over: Partial<HrChatDeps> = {}): HrChatDeps => ({
    runtime,
    broker: vaultA,
    publicUrl: 'https://app.ludy.test',
    fetch: mockTelegramFetch,
    saves: new HrChatSaveBudget(1000),
    tests: new HrChatTestBudget(1000),
    ...over,
  });

  const jobDeps = (over: Partial<HrChatJobDeps> = {}): HrChatJobDeps => ({
    runtime: worker,
    broker: vaultA,
    publicUrl: 'https://app.ludy.test',
    telegramFetch: mockTelegramFetch,
    slackFetch: mockSlackFetch as typeof fetch,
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
    const appPool = createPool({ connectionString: login('ludy_app', 'test-app-pw'), max: 4 });
    const workerPool = createPool({ connectionString: login('ludy_worker', 'test-worker-pw'), max: 4 });
    pools.push(appPool, workerPool);
    workerDb = createDb(workerPool);

    const defs = {
      commands: [...kernelCommands, ...hrCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries],
    };
    runtime = new Runtime(createDb(appPool), { manifests: TEST_MANIFESTS }).register(defs);
    worker = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register(defs);

    for (const key of ['owner', 'admin', 'member', 'unlinked', 'viewer']) {
      users[key] = await upsertIdentity(createDb(appPool), {
        issuer: 'hr15',
        subject: key,
        email: `${key}@hr15.test`,
        name: `User ${key}`,
      });
    }

    const created = await createOrg(runtime, asUser('owner'), 'Cong ty Stage 15');
    orgId = created.orgId;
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

    await sqlAdmin(
      `INSERT INTO ludy_hr.payroll_employee
         (org_id, legal_entity_id, user_id, display_name, status)
       VALUES ($1, $2, $3, 'Nguyen Nhan Vien', 'active')`,
      [orgId, legalEntityId, users.member],
    );
  }, 300_000);

  beforeEach(async () => {
    tgRequests.length = 0;
    slackRequests.length = 0;
    tgNextStatus = 200;
    slackNextStatus = 200;
    await sqlAdmin('DELETE FROM ludy_hr.chat_channel WHERE org_id = $1', [orgId]);
    await sqlAdmin(
      `UPDATE ludy_kernel.tenant SET apps_off = ARRAY[]::text[], apps_version = apps_version + 1 WHERE org_id = $1`,
      [orgId],
    );
    await sqlAdmin(
      `UPDATE ludy_kernel.tenant_member SET role = 'admin' WHERE org_id = $1 AND user_id = $2`,
      [orgId, users.admin],
    );
    await sqlAdmin('UPDATE ludy_kernel.user_account SET disabled_at = NULL WHERE id = $1', [users.admin]);
  });

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('seals Telegram & Slack credentials with CredentialBroker, enforces role before Telegram probe, blocks bad URLs, and never exposes secrets in API queries', async () => {
    // Non-admin member is refused BEFORE any outbound Telegram probe is made.
    tgRequests.length = 0;
    await expect(
      saveHrChatChannel(
        apiDeps(),
        { orgId, orgSlug: 'cty-15', actor: asUser('member'), role: 'member' },
        { kind: 'telegram', label: 'Forbidden Probe', botToken: TG_TOKEN, chatId: '-1001234567890' },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(tgRequests).toHaveLength(0);

    const tg = await saveHrChatChannel(
      apiDeps(),
      { orgId, orgSlug: 'cty-15', actor: asUser('owner'), role: 'owner' },
      { kind: 'telegram', label: 'Nhom duyet HR', botToken: TG_TOKEN, chatId: '-1001234567890' },
    );
    const slack = await saveHrChatChannel(
      apiDeps(),
      { orgId, orgSlug: 'cty-15', actor: asUser('admin'), role: 'admin' },
      { kind: 'slack', label: 'Slack HR', webhookUrl: SLACK_URL },
    );
    expect(tg.kind).toBe('telegram');
    expect(slack.kind).toBe('slack');

    // Verify full botToken & chatId (checked.target.*) were sealed cleanly.
    const tgTarget = await worker.query<{ keyId: string; envelope: string } | null>(
      'hr.chat.target',
      { channelId: tg.id },
      { actor: { type: 'system', component: 'hr.chat.test' }, orgId },
    );
    expect(tgTarget).not.toBeNull();
    const openedTg = JSON.parse(
      vaultA.open(
        { keyId: tgTarget!.keyId, envelope: Buffer.from(tgTarget!.envelope, 'base64') },
        { orgId, provider: HR_CHAT_PROVIDER, externalAccountId: tg.id },
      ),
    ) as { kind: string; botToken: string; chatId: string };
    expect(openedTg).toEqual({ kind: 'telegram', botToken: TG_TOKEN, chatId: '-1001234567890' });

    const listed = await query<HrChatChannelListResult>('owner', 'hr.chat.channels');
    expect(listed.channels).toHaveLength(2);
    expect(JSON.stringify(listed)).not.toContain(TG_TOKEN);
    expect(JSON.stringify(listed)).not.toContain('stage15testsecretxyz');

    await expect(
      saveHrChatChannel(
        apiDeps(),
        { orgId, orgSlug: 'cty-15', actor: asUser('owner'), role: 'owner' },
        { kind: 'slack', label: 'Bad Slack', webhookUrl: 'https://evil.example/webhook' },
      ),
    ).rejects.toMatchObject({ code: 'HR_CHAT_URL_INVALID' });

    await expect(query('member', 'hr.chat.channels')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(query('viewer', 'hr.chat.channels')).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('enforces strict PDPL summary_meta allowlist, rejects sensitive terms/numbers and .. deep_link_path traversal in both app and SQL', async () => {
    const ch = await saveHrChatChannel(
      apiDeps(),
      { orgId, orgSlug: 'cty-15', actor: asUser('owner'), role: 'owner' },
      { kind: 'telegram', label: 'PDPL Check', botToken: TG_TOKEN, chatId: '-1001234567890' },
    );

    // Allowed safe metadata passes cleanly
    const safeOk = await exec<{ deliveryId: string }>('owner', 'hr.chat.enqueue', {
      channelId: ch.id,
      kind: 'approval_pending',
      dedupeKey: 'pdpl-safe-ok',
      deepLinkPath: '/cty-15/hr/attendance?tab=approvals',
      summaryMeta: { event: 'leave_pending', title: 'Co don cho duyet', period: '2026-12', count: 2 },
    });
    expect(safeOk.deliveryId).toBeTruthy();

    // Unlisted keys (including pit_amount, pdf_url, luong, pay number) fail both app and SQL checks
    for (const [key, val] of [
      ['salary', '10000000'],
      ['net_pay', '10000000'],
      ['pit_amount', '500000'],
      ['pay', 15000000],
      ['pdf_url', 'https://example.com/p.pdf'],
      ['luong', '20000000'],
      ['title', 'Bao cao lương thang'],
      ['bhxh', '1000000'],
      ['bank_account', '19001234'],
      ['cccd', 'synthetic-id-123'],
      ['payslip_pdf', 'x.pdf'],
    ] as const) {
      await expect(
        exec('owner', 'hr.chat.enqueue', {
          channelId: ch.id,
          kind: 'payslip_ready',
          dedupeKey: `pdpl-${key}`,
          deepLinkPath: '/cty-15/hr/my',
          summaryMeta: { [key]: val },
        }),
      ).rejects.toMatchObject({ code: 'HR_CHAT_PDPL_FORBIDDEN_FIELD' });

      await expect(
        sqlAdmin(
          `INSERT INTO ludy_hr.chat_delivery (org_id, channel_id, kind, dedupe_key, deep_link_path, summary_meta)
           VALUES ($1, $2, 'test', $3, '/hr/my', $4::jsonb)`,
          [orgId, ch.id, `sql-pdpl-${key}`, JSON.stringify({ [key]: val })],
        ),
      ).rejects.toThrow();
    }

    // Path traversal (.. and %2e%2e) rejected in both app and SQL
    for (const badPath of ['/cty-15/hr/../secrets', '/cty-15/hr/%2e%2e/secrets']) {
      await expect(
        exec('owner', 'hr.chat.enqueue', {
          channelId: ch.id,
          kind: 'test',
          dedupeKey: `bad-path-${badPath}`,
          deepLinkPath: badPath,
          summaryMeta: { title: 'Test' },
        }),
      ).rejects.toThrow();

      await expect(
        sqlAdmin(
          `INSERT INTO ludy_hr.chat_delivery (org_id, channel_id, kind, dedupe_key, deep_link_path, summary_meta)
           VALUES ($1, $2, 'test', $3, $4, '{}'::jsonb)`,
          [orgId, ch.id, `sql-${badPath}`, badPath],
        ),
      ).rejects.toThrow();
    }

    // Exact uppercase system employee codes (NV-<8 hex>) containing CCCD pass both app and SQL checks (#13217),
    // including adjacent codes separated by a single space.
    for (const [idx, title] of [
      'NV-1ACCCD07',
      'Ludy HR: Den han danh gia ket thuc thu viec (NV-1ACCCD07)',
      'NV-1ACCCD07 NV-2BCCCD08',
    ].entries()) {
      const ok = await exec<{ deliveryId: string }>('owner', 'hr.chat.enqueue', {
        channelId: ch.id,
        kind: 'probation_milestone_reminder',
        dedupeKey: `nv-code-ok-${idx}`,
        deepLinkPath: '/cty-15/hr/employees',
        summaryMeta: { title },
      });
      expect(ok.deliveryId).toBeTruthy();

      const inserted = await sqlAdmin<{ id: string }>(
        `INSERT INTO ludy_hr.chat_delivery (org_id, channel_id, kind, dedupe_key, deep_link_path, summary_meta)
         VALUES ($1, $2, 'test', $3, '/hr/employees', $4::jsonb)
         RETURNING id`,
        [orgId, ch.id, `sql-nv-code-ok-${idx}`, JSON.stringify({ title })],
      );
      expect(inserted.rows).toHaveLength(1);
    }

    // Free-text, lowercase, malformed, embedded, and adjacent forbidden keywords stay refused in both app and SQL.
    for (const [idx, title] of [
      'CCCD 079123456789',
      'số CCCD',
      'luong',
      'lương',
      'lu\u031bo\u031bng',
      'cccd123',
      'my_cccd',
      'nv-1acccd07',
      'NV-1acccd07',
      'NV-1ACCCD0',
      'NV-1ACCCD070',
      'XNV-1ACCCD07',
      'my_NV-1ACCCD07',
      'sốNV-1ACCCD07',
      'so\u0302\u0301NV-1ACCCD07',
      's\u0301NV-1ACCCD07',
      'NV-1ACCCD07\u0301',
      'NV-1ACCCD07-CCCD',
      'bot12345:NV-1ACCCD07',
      'hooks.slack.com/services/NV-1ACCCD07',
      'Ludy HR: luong NV-1ACCCD07',
      `${'a'.repeat(190)} NV-1ACCCD07`,
    ].entries()) {
      await expect(
        exec('owner', 'hr.chat.enqueue', {
          channelId: ch.id,
          kind: 'probation_milestone_reminder',
          dedupeKey: `nv-code-bad-${idx}`,
          deepLinkPath: '/cty-15/hr/employees',
          summaryMeta: { title },
        }),
        title,
      ).rejects.toMatchObject({ code: 'HR_CHAT_PDPL_FORBIDDEN_FIELD' });

      await expect(
        sqlAdmin(
          `INSERT INTO ludy_hr.chat_delivery (org_id, channel_id, kind, dedupe_key, deep_link_path, summary_meta)
           VALUES ($1, $2, 'test', $3, '/hr/employees', $4::jsonb)`,
          [orgId, ch.id, `sql-nv-code-bad-${idx}`, JSON.stringify({ title })],
        ),
        title,
      ).rejects.toThrow();
    }
  });

  it('delivers link-only Telegram (with URL button) and Slack messages via worker sweep, dedupes, marks 5xx/timeout ambiguous, and never retries permanent 4xx failures', async () => {
    const tg = await saveHrChatChannel(
      apiDeps(),
      { orgId, orgSlug: 'cty-15', actor: asUser('owner'), role: 'owner' },
      { kind: 'telegram', label: 'Telegram Ops', botToken: TG_TOKEN, chatId: '-1001234567890' },
    );
    const slack = await saveHrChatChannel(
      apiDeps(),
      { orgId, orgSlug: 'cty-15', actor: asUser('owner'), role: 'owner' },
      { kind: 'slack', label: 'Slack Ops', webhookUrl: SLACK_URL },
    );

    const testRes = await testHrChatChannel(
      apiDeps(),
      { orgId, orgSlug: 'cty-15', actor: asUser('owner'), role: 'owner' },
      { channelId: tg.id },
    );
    expect(testRes.ok).toBe(true);
    expect(testRes.deliveryId).toBeTruthy();

    const firstEnqueue = await exec<{ deliveryId: string; deduplicated: boolean }>(
      'owner',
      'hr.chat.enqueue',
      {
        channelId: slack.id,
        kind: 'approval_pending',
        dedupeKey: 'dup-key-1',
        deepLinkPath: '/cty-15/hr/attendance?tab=approvals',
        summaryMeta: { event: 'leave_pending', title: 'Co 2 don nghi phep cho duyet' },
      },
    );
    const secondEnqueue = await exec<{ deliveryId: string; deduplicated: boolean }>(
      'owner',
      'hr.chat.enqueue',
      {
        channelId: slack.id,
        kind: 'approval_pending',
        dedupeKey: 'dup-key-1',
        deepLinkPath: '/cty-15/hr/attendance?tab=approvals',
        summaryMeta: { event: 'leave_pending', title: 'Co 2 don nghi phep cho duyet' },
      },
    );
    expect(firstEnqueue.deduplicated).toBe(false);
    expect(secondEnqueue.deduplicated).toBe(true);
    expect(secondEnqueue.deliveryId).toBe(firstEnqueue.deliveryId);

    tgRequests.length = 0;
    const sweep1 = await runHrChatSweep({ ...jobDeps(), workerDb });
    expect(sweep1.sent).toBe(2);

    const tgSend = tgRequests.find((r) => r.url.endsWith('/sendMessage'));
    expect(tgSend).toBeDefined();
    expect(tgSend!.body).toContain('inline_keyboard');
    expect(tgSend!.body).toContain('https://app.ludy.test/cty-15/hr/my');
    expect(slackRequests).toHaveLength(1);
    expect(slackRequests[0]!.body).toContain('https://app.ludy.test/cty-15/hr/attendance?tab=approvals');

    // Permanent 400 failure sets nextAttemptAt = null and is NOT re-picked by chat_delivery_open
    slackNextStatus = 400;
    const permFail = await exec<{ deliveryId: string }>('owner', 'hr.chat.enqueue', {
      channelId: slack.id,
      kind: 'contract_due',
      dedupeKey: 'perm-400-1',
      deepLinkPath: '/cty-15/hr/employees',
      summaryMeta: { title: 'Hop dong sap het han' },
    });
    const sweepPerm = await runHrChatSweep({ ...jobDeps(), workerDb });
    expect(sweepPerm.failed).toBe(1);
    const openAfterPerm = await sqlAdmin<{ id: string }>(
      `SELECT id FROM ludy_hr.chat_delivery_open(50) WHERE org_id = $1 AND id = $2`,
      [orgId, permFail.deliveryId],
    );
    expect(openAfterPerm.rows).toHaveLength(0);

    // Timeout / 5xx becomes ambiguous and is NOT retried by subsequent sweeps.
    slackNextStatus = 'timeout';
    const ambig = await exec<{ deliveryId: string }>('owner', 'hr.chat.enqueue', {
      channelId: slack.id,
      kind: 'contract_due',
      dedupeKey: 'ambig-1',
      deepLinkPath: '/cty-15/hr/employees',
      summaryMeta: { title: 'Hop dong sap het han' },
    });
    const sweep2 = await runHrChatSweep({ ...jobDeps(), workerDb });
    expect(sweep2.ambiguous).toBe(1);

    slackNextStatus = 200;
    const sweep3 = await runHrChatSweep({ ...jobDeps(), workerDb });
    expect(sweep3.sent).toBe(0);
    const ambigRow = await sqlAdmin<{ status: string; attempts: number }>(
      `SELECT status, attempts FROM ludy_hr.chat_delivery WHERE org_id = $1 AND id = $2`,
      [orgId, ambig.deliveryId],
    );
    expect(ambigRow.rows[0]).toEqual({ status: 'ambiguous', attempts: 1 });
  });

  it('reseals sealed targets during key rotation even when HR app is off (runsWhenOff) and excludes HR-off orgs from chat_delivery_open', async () => {
    const ch = await saveHrChatChannel(
      apiDeps(),
      { orgId, orgSlug: 'cty-15', actor: asUser('owner'), role: 'owner' },
      { kind: 'telegram', label: 'Reseal TG', botToken: TG_TOKEN, chatId: '-1001234567890' },
    );

    const queued = await exec<{ deliveryId: string }>('owner', 'hr.chat.enqueue', {
      channelId: ch.id,
      kind: 'test',
      dedupeKey: 'app-off-queued',
      deepLinkPath: '/cty-15/hr/my',
      summaryMeta: { title: 'Queued while HR on' },
    });

    // Turn HR off for the org
    await sqlAdmin(
      `UPDATE ludy_kernel.tenant SET apps_off = ARRAY['hr'], apps_version = apps_version + 1 WHERE org_id = $1`,
      [orgId],
    );

    // saveHrChatChannel refuses MODULE_OFF before outbound Telegram probe when HR is off
    tgRequests.length = 0;
    await expect(
      saveHrChatChannel(
        apiDeps(),
        { orgId, orgSlug: 'cty-15', actor: asUser('owner'), role: 'owner' },
        { kind: 'telegram', label: 'Off Module Probe', botToken: TG_TOKEN, chatId: '-1001234567890' },
      ),
    ).rejects.toMatchObject({ code: 'MODULE_OFF' });
    expect(tgRequests).toHaveLength(0);

    // chat_delivery_open excludes HR-off orgs so they do not starve active orgs, and direct job skips cleanly
    const openRows = await sqlAdmin<{ id: string }>(
      `SELECT id FROM ludy_hr.chat_delivery_open(50) WHERE org_id = $1`,
      [orgId],
    );
    expect(openRows.rows).toHaveLength(0);
    expect(await runHrChatJob(jobDeps(), { orgId, id: queued.deliveryId })).toBe('skipped');
    const resealRes = await resealCredentials({ runtime: worker, broker: vaultRotated, workerDb });
    expect(resealRes.resealed).toBeGreaterThanOrEqual(1);

    const keyRow = await sqlAdmin<{ key_id: string }>(
      `SELECT key_id FROM ludy_hr.chat_channel_target WHERE org_id = $1 AND channel_id = $2`,
      [orgId, ch.id],
    );
    expect(keyB.key.id).not.toBe(keyA.key.id);
    expect(keyRow.rows[0]?.key_id).toBe(keyB.key.id);

    // Verify new key B opens the resealed envelope cleanly
    const targetRes = await worker.query<{ keyId: string; envelope: string } | null>(
      'hr.chat.target',
      { channelId: ch.id },
      { actor: { type: 'system', component: 'hr.chat.reseal' }, orgId },
    );
    expect(targetRes).not.toBeNull();
    const opened = vaultOnlyB.open(
      { keyId: targetRes!.keyId, envelope: Buffer.from(targetRes!.envelope, 'base64') },
      { orgId, provider: HR_CHAT_PROVIDER, externalAccountId: ch.id },
    );
    expect(JSON.parse(opened)).toMatchObject({ kind: 'telegram', botToken: TG_TOKEN });
  });

  it('supports /hr/my employee Telegram opt-in with explicit PDPL consent, enforces consent on delivery, and stops after revoke', async () => {
    const ch = await saveHrChatChannel(
      apiDeps(),
      { orgId, orgSlug: 'cty-15', actor: asUser('owner'), role: 'owner' },
      { kind: 'telegram', label: 'HR Bot Cong ty', botToken: TG_TOKEN, chatId: '-1001234567890' },
    );

    // Unlinked member cannot opt in
    const unlinkedGet = await query<HrSelfChatLinkState>('unlinked', 'hr.self.chat_link.get');
    expect(unlinkedGet.linkedEmployee).toBe(false);
    await expect(
      exec('unlinked', 'hr.self.chat_link.save', {
        channelId: ch.id,
        externalChatId: '987654321',
        consentAccepted: true,
      }),
    ).rejects.toMatchObject({ code: 'HR_SELF_NOT_LINKED' });

    // Linked employee sees channel and opts in with PDPL consent
    const selfBefore = await query<HrSelfChatLinkState>('member', 'hr.self.chat_link.get');
    expect(selfBefore.linkedEmployee).toBe(true);
    expect(selfBefore.channels).toHaveLength(1);
    expect(selfBefore.activeLink).toBeNull();

    const saved = await exec<HrSelfChatLinkState>('member', 'hr.self.chat_link.save', {
      channelId: ch.id,
      externalChatId: '987654321',
      consentAccepted: true,
    });
    expect(saved.activeLink).toMatchObject({
      channelId: ch.id,
      externalChatId: '987654321',
      revokedAt: null,
    });

    // Personal delivery sends to employee's externalChatId (987654321)
    const d1 = await exec<{ deliveryId: string }>('owner', 'hr.chat.enqueue', {
      channelId: ch.id,
      recipientUserId: users.member,
      kind: 'payslip_published',
      dedupeKey: 'emp-personal-1',
      deepLinkPath: '/cty-15/hr/my',
      summaryMeta: { title: 'Ban co thong bao moi can xem', period: '2026-12' },
    });
    tgRequests.length = 0;
    const sweepPersonal = await runHrChatSweep({ ...jobDeps(), workerDb });
    expect(sweepPersonal.sent).toBe(1);
    const sendCall = tgRequests.find((r) => r.url.endsWith('/sendMessage'));
    expect(sendCall?.body).toContain('"chat_id":"987654321"');

    // Employee revokes consent -> queued personal notification skips cleanly
    const revoked = await exec<HrSelfChatLinkState>('member', 'hr.self.chat_link.revoke', {
      channelId: ch.id,
    });
    expect(revoked.activeLink).toBeNull();

    const d2 = await exec<{ deliveryId: string }>('owner', 'hr.chat.enqueue', {
      channelId: ch.id,
      recipientUserId: users.member,
      kind: 'payslip_published',
      dedupeKey: 'emp-personal-2',
      deepLinkPath: '/cty-15/hr/my',
      summaryMeta: { title: 'Thong bao tiep theo' },
    });
    tgRequests.length = 0;
    const jobRes = await runHrChatJob(jobDeps(), { orgId, id: d2.deliveryId });
    expect(jobRes).toBe('skipped');
    expect(tgRequests).toHaveLength(0);
    const d2Row = await sqlAdmin<{ status: string; last_error_code: string | null }>(
      `SELECT status, last_error_code FROM ludy_hr.chat_delivery WHERE org_id = $1 AND id = $2`,
      [orgId, d2.deliveryId],
    );
    expect(d2Row.rows[0]).toEqual({ status: 'skipped', last_error_code: 'HR_CHAT_CONSENT_REVOKED' });
    expect(d1.deliveryId).not.toBe(d2.deliveryId);

    // Re-opt-in, then mark employee ended -> personal delivery skips even before link row is revoked
    await exec<HrSelfChatLinkState>('member', 'hr.self.chat_link.save', {
      channelId: ch.id,
      externalChatId: '987654321',
      consentAccepted: true,
    });
    const d3 = await exec<{ deliveryId: string }>('owner', 'hr.chat.enqueue', {
      channelId: ch.id,
      recipientUserId: users.member,
      kind: 'approval_pending',
      dedupeKey: 'emp-ended-3',
      deepLinkPath: '/cty-15/hr/my',
      summaryMeta: { title: 'Cap nhat moi' },
    });
    await sqlAdmin(
      `UPDATE ludy_hr.payroll_employee SET status = 'ended', ended_on = '2010-01-01' WHERE org_id = $1 AND user_id = $2`,
      [orgId, users.member],
    );
    await expect(
      exec('member', 'hr.self.chat_link.save', {
        channelId: ch.id,
        externalChatId: '987654321',
        consentAccepted: true,
      }),
    ).rejects.toMatchObject({ code: 'HR_SELF_NOT_LINKED' });
    expect(await runHrChatJob(jobDeps(), { orgId, id: d3.deliveryId })).toBe('skipped');

    // Real hr.payroll.employee.erase revokes member_chat_link cleanly
    const targetEmployeeId = (
      await sqlAdmin<{ id: string }>(
        `SELECT id FROM ludy_hr.payroll_employee WHERE org_id = $1 AND user_id = $2`,
        [orgId, users.member],
      )
    ).rows[0]!.id;
    await runtime.execute(
      'hr.payroll.employee.erase',
      {
        employeeId: targetEmployeeId,
      },
      {
        actor: {
          type: 'user',
          userId: users.owner!,
          aal: 'aal2',
          sessionId: randomUUID(),
          mfaAt: Math.floor(Date.now() / 1000),
        },
        orgId,
      },
    );
    const linkAfterErase = await sqlAdmin<{ revoked_at: Date | null }>(
      `SELECT revoked_at FROM ludy_hr.member_chat_link WHERE org_id = $1 AND user_id = $2 ORDER BY created_at DESC LIMIT 1`,
      [orgId, users.member],
    );
    expect(linkAfterErase.rows[0]?.revoked_at).not.toBeNull();
  });

  it('skips delivery when the admin who saved the channel is demoted (CHAT_ALERT_OWNER_LEFT)', async () => {
    const ch = await saveHrChatChannel(
      apiDeps(),
      { orgId, orgSlug: 'cty-15', actor: asUser('admin'), role: 'admin' },
      { kind: 'slack', label: 'Admin Slack', webhookUrl: SLACK_URL },
    );
    const queued = await exec<{ deliveryId: string }>('owner', 'hr.chat.enqueue', {
      channelId: ch.id,
      kind: 'test',
      dedupeKey: 'admin-demote-1',
      deepLinkPath: '/cty-15/hr/my',
      summaryMeta: { title: 'Before demotion' },
    });

    await sqlAdmin(
      `UPDATE ludy_kernel.tenant_member SET role = 'member' WHERE org_id = $1 AND user_id = $2`,
      [orgId, users.admin],
    );

    const sweep = await runHrChatSweep({ ...jobDeps(), workerDb });
    expect(sweep.skipped).toBe(1);
    expect(slackRequests).toHaveLength(0);

    const row = await sqlAdmin<{ status: string; last_error_code: string | null }>(
      `SELECT status, last_error_code FROM ludy_hr.chat_delivery WHERE org_id = $1 AND id = $2`,
      [orgId, queued.deliveryId],
    );
    expect(row.rows[0]).toEqual({ status: 'skipped', last_error_code: 'CHAT_ALERT_OWNER_LEFT' });
  });
});
