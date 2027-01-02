// SPDX-License-Identifier: AGPL-3.0-only
// Protected invariant mirror of Live Ask Vy mid-call copilot checks (Refs #12377, from PR #12373 / #12364, ADR-0047, ADR-0049):
// - meetings.ask.lines({ live: true }) and runMeetingAsk(..., live: true) enforce recorder-only isolation even on org-visible meetings
//   with explicit readers (attendee, outsider, owner, admin get [] and 0 model calls).
// - viewer, system actor, and MCP grants (even with ludy.read) are refused with FORBIDDEN (403); cross-org callers get [] on their own org
//   and NOT_A_MEMBER (403) when naming this org.
// - Erased-party and other-user meeting_brief_draft rows are strictly excluded even for the recorder.
// - text_retention_date fails closed on Vietnam calendar day boundaries (today and yesterday return [] and 0 model calls; tomorrow returns live lines).
// - Live ask input schemas reject live: true without meetingId, combined with target or window, and live: false.
// Part of the invariant suite: imports only package code under test and test/invariant/fixtures.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AiMeter } from '@ludy/agent';
import type { ModelPort } from '@ludy/agent/member-vy';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { zAskInput, zAskMeetingLinesInput, zId, type AskLines } from '@ludy/kernel-contract';
import { Runtime, type UserActor } from '@ludy/kernel-runtime';
import { meetingsCommands, meetingsQueries, setSummaryEnabled } from '@ludy/mod-meetings';
import { DraftBudget } from '../../src/ai-draft-limit.ts';
import { runMeetingAsk, type MeetingAskDeps } from '../../src/member-vy-ports.ts';
import {
  createDbClient,
  createDbPool,
  dropTestDatabase,
  resolveDbIdentifiers,
  setActiveRolePasswords,
  type DbIdentifiers,
} from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const ERASED_PARTY_SECRET = 'BI-MAT-KHACH-DA-XOA';
const OTHER_USER_DRAFT_SECRET = 'BI-MAT-NHAP-NGUOI-KHAC';
const VN_TODAY_SQL = `(timezone('Asia/Ho_Chi_Minh', now()))::date`;

suite('meetings.ask.lines live copilot invariants (#12377, #12364, ADR-0047)', () => {
  const dbName = `ludy_test_ask_live_inv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  const pools: pg.Pool[] = [];
  let orgId = '';
  let otherOrgId = '';
  let runtime: Runtime;
  let workerRuntime: Runtime;
  const users: Record<string, string> = {};
  const asUser = (who: string): UserActor => ({ type: 'user', userId: users[who] as string, aal: 'aal1' });

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }
  const sqlAdmin = <R extends pg.QueryResultRow = pg.QueryResultRow>(text: string, params: unknown[] = []) =>
    admin((c) => c.query<R>(text, params));

  let modelCalls = 0;
  let lastData: { question: string; lines: Array<{ n: number; meeting: string; text: string }> } | null = null;
  const logged: string[] = [];
  const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) =>
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void logged.push(args.map(String).join(' '))),
  );

  afterEach(() => {
    const captured = logged.join('\n');
    expect(captured).not.toContain(ERASED_PARTY_SECRET);
    expect(captured).not.toContain(OTHER_USER_DRAFT_SECRET);
    logged.length = 0;
    modelCalls = 0;
    lastData = null;
    setSummaryEnabled(true);
  });

  const answering = (
    pick: (lines: Array<{ n: number; meeting: string; text: string }>) => Array<{ text: string; cites: unknown[] }>,
  ): ModelPort => ({
    generate: async (_who, prompt) => {
      modelCalls += 1;
      const data = /<subject-[0-9a-f]+>\n([\s\S]*?)\n<\/subject-[0-9a-f]+>/.exec(prompt.user)?.[1] ?? '{}';
      lastData = JSON.parse(data) as NonNullable<typeof lastData>;
      return { text: JSON.stringify({ sentences: pick(lastData.lines) }), usage: { inputTokens: 120, outputTokens: 50 } };
    },
  });
  const meter: AiMeter = { admit: async () => undefined, record: async () => undefined };
  const deps = (over: Partial<MeetingAskDeps> = {}): MeetingAskDeps => ({
    runtime,
    model: answering((lines) => [{ text: 'Khách đồng ý chiết khấu 8%.', cites: [lines[0]?.n] }]),
    meter: () => meter,
    budget: new DraftBudget({ perUserPerMinute: 100, perOrgPerMinute: 100 }),
    timeoutMs: 2000,
    ...over,
  });

  async function seedMeeting(opts: {
    recorder: string;
    title: string;
    visibility?: 'attendees' | 'org';
    readers?: string[];
    retentionSql?: string;
    startedAt?: string;
  }): Promise<string> {
    const id = randomUUID();
    const visibility = opts.visibility ?? 'org';
    const retentionSql = opts.retentionSql ?? `${VN_TODAY_SQL} + 365`;
    const startedAt = opts.startedAt ?? '2026-12-24T03:00:00Z';
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting (org_id, id, title, language, started_at, recorder_user_id, visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date)
       VALUES ($1, $2, $3, 'vi', $4, $5, $6, 'ready', 'told_at_start', $5, now(), '1.0', ${VN_TODAY_SQL} + 20, ${retentionSql})`,
      [orgId, id, opts.title, startedAt, users[opts.recorder], visibility],
    );
    for (const reader of opts.readers ?? []) {
      await sqlAdmin('INSERT INTO ludy_meetings.meeting_reader (org_id, id, meeting_id, user_id) VALUES ($1, $2, $3, $4)', [
        orgId,
        randomUUID(),
        id,
        users[reader],
      ]);
    }
    return id;
  }

  const queryLiveLines = (actor: UserActor, targetOrg: string, meetingId: string, question: string) =>
    runtime.query<AskLines>('meetings.ask.lines', { question, meetingId, live: true }, { actor, orgId: targetOrg });

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();
    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);
    const login = (username: string, password: string) => {
      const url = new URL(adminUrl);
      url.username = dbIds ? dbIds.roleName(username) : username;
      url.password = password;
      return url.toString();
    };
    const appPool = createDbPool({ connectionString: login('ludy_app', 'test-app-pw'), max: 4 }, dbIds);
    const workerPool = createDbPool({ connectionString: login('ludy_worker', 'test-worker-pw'), max: 2 }, dbIds);
    pools.push(appPool, workerPool);
    const appDb = createDb(appPool);
    const registry = {
      commands: [...kernelCommands, ...meetingsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...meetingsQueries],
    };
    runtime = new Runtime(appDb, { manifests: TEST_MANIFESTS }).register(registry);
    workerRuntime = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register(registry);
    setSummaryEnabled(true);
    for (const key of ['owner', 'admin', 'recorder', 'attendee', 'outsider', 'viewer', 'otherOrgUser']) {
      users[key] = await upsertIdentity(appDb, {
        issuer: 'ask-live-inv',
        subject: key,
        email: `${key}@ask-live-inv.test`,
        name: key,
      });
    }
    orgId = (await createOrg(runtime, asUser('owner'), 'Công ty Live Ask Bất Biến')).orgId;
    otherOrgId = (await createOrg(runtime, asUser('otherOrgUser'), 'Công ty Khác Bất Biến')).orgId;
    await sqlAdmin(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'member'), ($1, $5, 'member'), ($1, $6, 'viewer')`,
      [orgId, users.admin, users.recorder, users.attendee, users.outsider, users.viewer],
    );
  }, 300_000);

  afterAll(async () => {
    spies.forEach((s) => s.mockRestore());
    setSummaryEnabled(false);
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    await dropTestDatabase(ADMIN, dbName);
  });

  it('enforces recorder-only isolation, brief-draft privacy, actor gates, and cross-org denial on live ask', async () => {
    const activeMeetingId = await seedMeeting({
      recorder: 'recorder',
      title: 'Họp chốt giá An Tâm',
      visibility: 'org',
      readers: ['attendee'],
    });
    const liveLineId = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_meetings.live_line (org_id, id, meeting_id, seq, start_seconds, end_seconds, text)
       VALUES ($1, $2, $3, 0, 95, 110, 'Khách An Tâm đề nghị chiết khấu 8% cho hợp đồng năm')`,
      [orgId, liveLineId, activeMeetingId],
    );
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting_note (org_id, id, meeting_id, body)
       VALUES ($1, $2, $3, $4)`,
      [orgId, randomUUID(), activeMeetingId, '[02:15] [Giá/Chốt] Đồng ý giữ giá 120 triệu nếu ký trong tháng'],
    );
    const activePartyId = (
      await sqlAdmin<{ id: string }>(
        `INSERT INTO ludy_kernel.party (org_id, name, kind) VALUES ($1, 'Công ty An Tâm', 'organization') RETURNING id`,
        [orgId],
      )
    ).rows[0]!.id;
    const erasedPartyId = (
      await sqlAdmin<{ id: string }>(
        `INSERT INTO ludy_kernel.party (org_id, name, kind, erased_at) VALUES ($1, 'Công ty Đã Xóa', 'organization', now()) RETURNING id`,
        [orgId],
      )
    ).rows[0]!.id;
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting_brief_draft (org_id, id, user_id, target_kind, target_id, party_id, body)
       VALUES ($1, $2, $3, 'meeting', $4, $5, 'Ghi chú trước họp: hỏi thêm về điều khoản thanh toán hai đợt'),
              ($1, $6, $3, 'meeting', $4, $7, $8),
              ($1, $9, $10, 'meeting', $4, $5, $11)`,
      [
        orgId,
        randomUUID(),
        users.recorder,
        activeMeetingId,
        activePartyId,
        randomUUID(),
        erasedPartyId,
        `${ERASED_PARTY_SECRET} không được lọt ra`,
        randomUUID(),
        users.attendee,
        `${OTHER_USER_DRAFT_SECRET} chiết khấu 120 triệu không được lọt ra`,
      ],
    );

    // 1. Recorder receives grounded lines across live_line, meeting_note, and own active-party brief draft only.
    const recorderRead = await queryLiveLines(
      asUser('recorder'),
      orgId,
      activeMeetingId,
      'Tóm tắt nhanh những điểm chính từ đầu cuộc họp đến giờ.',
    );
    expect(recorderRead.lines.length).toBeGreaterThanOrEqual(3);
    expect(recorderRead.lines.every((l) => zId.safeParse(l.segmentId).success)).toBe(true);
    expect(recorderRead.lines.some((l) => l.segmentId === liveLineId && l.startSeconds === 95)).toBe(true);
    expect(recorderRead.lines.some((l) => l.startSeconds === 135 && l.text.includes('120 triệu'))).toBe(true);
    expect(recorderRead.lines.some((l) => l.text.includes('thanh toán hai đợt'))).toBe(true);
    expect(recorderRead.lines.some((l) => l.text.includes(ERASED_PARTY_SECRET))).toBe(false);
    expect(recorderRead.lines.some((l) => l.text.includes(OTHER_USER_DRAFT_SECRET))).toBe(false);

    // 2. Full runMeetingAsk(..., live: true) passes only allowed lines to the model.
    const answer = await runMeetingAsk(
      deps({
        model: answering((lines) => {
          const liveIdx = lines.find((l) => l.text.includes('8%'))?.n ?? lines[0]!.n;
          const noteIdx = lines.find((l) => l.text.includes('120 triệu'))?.n ?? lines[0]!.n;
          return [{ text: 'Khách đề nghị chiết khấu 8% và đồng ý giữ giá 120 triệu.', cites: [liveIdx, noteIdx] }];
        }),
      }),
      orgId,
      asUser('recorder'),
      'Mức giá và chiết khấu khách đang bàn là gì?',
      activeMeetingId,
      undefined,
      undefined,
      true,
    );
    expect(modelCalls).toBe(1);
    expect(answer.state).toBe('answered');
    expect(JSON.stringify(lastData)).not.toContain(ERASED_PARTY_SECRET);
    expect(JSON.stringify(lastData)).not.toContain(OTHER_USER_DRAFT_SECRET);

    // 3. Recorder-only isolation (ADR-0047): attendee (explicit reader), outsider, owner, and admin get [] and 0 model calls
    // even though the meeting visibility is 'org' and attendee owns a matching meeting_brief_draft.
    for (const nonRecorder of ['attendee', 'outsider', 'owner', 'admin'] as const) {
      for (const question of [
        'Chiết khấu và giá 120 triệu là gì?',
        'Tóm tắt nhanh những điểm chính từ đầu cuộc họp đến giờ.',
      ]) {
        const read = await queryLiveLines(asUser(nonRecorder), orgId, activeMeetingId, question);
        expect(read.lines, `${nonRecorder} must receive empty lines for "${question}"`).toEqual([]);

        modelCalls = 0;
        const denied = await runMeetingAsk(
          deps(),
          orgId,
          asUser(nonRecorder),
          question,
          activeMeetingId,
          undefined,
          undefined,
          true,
        );
        expect(denied.state, `${nonRecorder} must get state=none for "${question}"`).toBe('none');
        expect(denied.hits).toEqual([]);
        expect(denied.sentences).toEqual([]);
        expect(modelCalls, `${nonRecorder} must trigger 0 model calls for "${question}"`).toBe(0);
      }
    }

    // 4. Viewer, system actor, and a valid owner-held company MCP grant (holding ludy.read) are refused with FORBIDDEN (403).
    await expect(queryLiveLines(asUser('viewer'), orgId, activeMeetingId, 'Chiết khấu?')).rejects.toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
    });
    await expect(
      workerRuntime.query(
        'meetings.ask.lines',
        { question: 'Chiết khấu?', meetingId: activeMeetingId, live: true },
        { actor: { type: 'system', component: 'test.ask-live-inv' }, orgId },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Seed a meeting recorded by the owner (company MCP grants require role owner or admin per mcp_grant_standing).
    const ownerMeetingId = await seedMeeting({
      recorder: 'owner',
      title: 'Họp của chủ sở hữu cho kiểm thử MCP',
      visibility: 'org',
    });
    await sqlAdmin(
      `INSERT INTO ludy_meetings.live_line (org_id, id, meeting_id, seq, start_seconds, end_seconds, text)
       VALUES ($1, $2, $3, 0, 10, 20, 'Chủ sở hữu bàn về chiết khấu MCP riêng tư')`,
      [orgId, randomUUID(), ownerMeetingId],
    );
    const ownerDirect = await queryLiveLines(asUser('owner'), orgId, ownerMeetingId, 'chiết khấu MCP');
    expect(ownerDirect.lines.length, 'owner without MCP grant reads own live lines').toBeGreaterThanOrEqual(1);

    const grantId = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, 'Client', 'client.example.test', ARRAY['ludy.read'], $5, clock_timestamp(), now() + interval '7 days', $3::uuid, 'company', NULL)`,
      [orgId, grantId, users.owner, `c-${grantId}`, `o-${grantId}`],
    );
    const mcpOwner: UserActor = {
      type: 'user',
      userId: users.owner as string,
      aal: 'aal1',
      mcp: { grantId, clientId: `c-${grantId}`, clientName: 'Client', scopes: ['ludy.read'], kind: 'company' },
    };
    await expect(queryLiveLines(mcpOwner, orgId, ownerMeetingId, 'chiết khấu MCP')).rejects.toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
      details: { rule: 'mcp_scope' },
    });

    // 5. Cross-org caller gets [] and 0 model calls on their own org, and NOT_A_MEMBER (403) when naming this org.
    const crossOrg = await queryLiveLines(asUser('otherOrgUser'), otherOrgId, activeMeetingId, 'Chiết khấu 8% là gì?');
    expect(crossOrg.lines).toEqual([]);
    modelCalls = 0;
    const crossOrgAsk = await runMeetingAsk(
      deps(),
      otherOrgId,
      asUser('otherOrgUser'),
      'Chiết khấu 8% là gì?',
      activeMeetingId,
      undefined,
      undefined,
      true,
    );
    expect(crossOrgAsk.state).toBe('none');
    expect(modelCalls).toBe(0);
    await expect(queryLiveLines(asUser('otherOrgUser'), orgId, activeMeetingId, 'Chiết khấu 8% là gì?')).rejects.toMatchObject({
      code: 'NOT_A_MEMBER',
      status: 403,
    });
  });

  it('fails closed on Vietnam-day text_retention_date cutoff even for the recorder', async () => {
    const expiredTodayId = await seedMeeting({
      recorder: 'recorder',
      title: 'Họp hết hạn hôm nay',
      retentionSql: VN_TODAY_SQL,
    });
    const expiredYesterdayId = await seedMeeting({
      recorder: 'recorder',
      title: 'Họp hết hạn hôm qua',
      retentionSql: `${VN_TODAY_SQL} - 1`,
    });
    const liveTomorrowId = await seedMeeting({
      recorder: 'recorder',
      title: 'Họp còn hạn ngày mai',
      retentionSql: `${VN_TODAY_SQL} + 1`,
    });
    for (const [id, text, note] of [
      [expiredTodayId, 'Nội dung hết hạn hôm nay', '[00:15] [Quan trọng] Ghi chú hết hạn hôm nay'],
      [expiredYesterdayId, 'Nội dung hết hạn hôm qua', '[00:15] [Quan trọng] Ghi chú hết hạn hôm qua'],
      [liveTomorrowId, 'Nội dung còn hạn ngày mai', '[00:15] [Quan trọng] Ghi chú còn hạn ngày mai'],
    ] as const) {
      await sqlAdmin(
        `INSERT INTO ludy_meetings.live_line (org_id, id, meeting_id, seq, start_seconds, end_seconds, text)
         VALUES ($1, $2, $3, 0, 10, 20, $4)`,
        [orgId, randomUUID(), id, text],
      );
      await sqlAdmin(
        `INSERT INTO ludy_meetings.meeting_note (org_id, id, meeting_id, body) VALUES ($1, $2, $3, $4)`,
        [orgId, randomUUID(), id, note],
      );
    }

    for (const expiredId of [expiredTodayId, expiredYesterdayId]) {
      const read = await queryLiveLines(asUser('recorder'), orgId, expiredId, 'Nội dung hết hạn là gì?');
      expect(read.lines).toEqual([]);

      modelCalls = 0;
      const answer = await runMeetingAsk(
        deps(),
        orgId,
        asUser('recorder'),
        'Nội dung hết hạn là gì?',
        expiredId,
        undefined,
        undefined,
        true,
      );
      expect(answer.state).toBe('none');
      expect(modelCalls).toBe(0);
    }

    // One day past today in Vietnam time remains readable by the recorder, pinning the strict > cutoff.
    const liveRead = await queryLiveLines(asUser('recorder'), orgId, liveTomorrowId, 'Nội dung còn hạn ngày mai');
    expect(liveRead.lines.some((l) => l.text.includes('còn hạn ngày mai'))).toBe(true);
  });

  it('rejects live: true when meetingId is missing or combined with target or window, and rejects live: false', () => {
    const meetingId = randomUUID();
    const partyId = randomUUID();
    for (const schema of [zAskInput, zAskMeetingLinesInput]) {
      expect(schema.safeParse({ question: 'Tóm tắt nhanh', live: true }).success).toBe(false);
      // target without meetingId is valid for non-live queries, so it must be explicitly rejected when live: true.
      expect(
        schema.safeParse({ question: 'Tóm tắt nhanh', target: { kind: 'party', targetId: partyId }, live: true })
          .success,
      ).toBe(false);
      expect(
        schema.safeParse({ question: 'Tóm tắt nhanh', meetingId, target: { kind: 'party', targetId: partyId }, live: true })
          .success,
      ).toBe(false);
      const windowResult = schema.safeParse({ question: 'Tóm tắt nhanh', meetingId, window: 'days30', live: true });
      expect(windowResult.success).toBe(false);
      if (!windowResult.success) {
        expect(windowResult.error.issues.some((issue) => issue.path.includes('window'))).toBe(true);
      }
      expect(schema.safeParse({ question: 'Tóm tắt nhanh', meetingId, live: false }).success).toBe(false);
      expect(schema.safeParse({ question: 'Tóm tắt nhanh', meetingId, live: true }).success).toBe(true);
    }
  });
});
