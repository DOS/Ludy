// SPDX-License-Identifier: AGPL-3.0-only
// Real-Postgres RLS & contract tests for Live Ask Vy mid-call copilot (#12364, ADR-0047, ADR-0049):
// verifies recorder-only isolation (attendee, outsider, owner, admin, and cross-org callers get empty lines and 0 model calls),
// retention-date expiry fail-closed, erased party brief draft exclusion, grounding across live_line + meeting_note +
// meeting_brief_draft + previous series brief facts, broad slash-prompt fallback, and live schema guards.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AiMeter } from '@ludy/agent';
import type { ModelPort } from '@ludy/agent/member-vy';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { zAskInput, zAskMeetingLinesInput, zId } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { meetingsCommands, meetingsQueries, setSummaryEnabled } from '@ludy/mod-meetings';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { plainAskLines, runMeetingAsk, type MeetingAskDeps } from '../src/member-vy-ports.ts';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Live Ask Vy mid-call copilot (ADR-0047, #12364)', () => {
  const dbName = `ludy_test_ask_live_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let orgId = '';
  let otherOrgId = '';
  let runtime: Runtime;
  const users: Record<string, string> = {};
  const asUser = (who: string) => ({ type: 'user' as const, userId: users[who] as string, aal: 'aal1' as const });
  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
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
    retention?: string;
    seriesId?: string | null;
    startedAt?: string;
    status?: string;
  }): Promise<string> {
    const id = randomUUID();
    const visibility = opts.visibility ?? 'org';
    const retention = opts.retention ?? 'current_date + 365';
    const startedAt = opts.startedAt ?? '2026-12-24T03:00:00Z';
    const status = opts.status ?? 'ready';
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting (org_id, id, title, language, started_at, recorder_user_id, visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date, series_id)
       VALUES ($1, $2, $3, 'vi', $4, $5, $6, $7, 'told_at_start', $5, now(), '1.0', current_date + 20, ${retention}, $8)`,
      [orgId, id, opts.title, startedAt, users[opts.recorder], visibility, status, opts.seriesId ?? null],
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
    const url = new URL(adminUrl);
    url.username = 'ludy_app';
    url.password = 'test-app-pw';
    const appPool = createPool({ connectionString: url.toString(), max: 4 });
    pools.push(appPool);
    runtime = new Runtime(createDb(appPool), { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...meetingsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...meetingsQueries],
    });
    setSummaryEnabled(true);
    for (const key of ['owner', 'admin', 'recorder', 'attendee', 'outsider', 'otherOrgUser']) {
      users[key] = await upsertIdentity(createDb(appPool), {
        issuer: 'ask-live',
        subject: key,
        email: `${key}@ask-live.test`,
        name: key,
      });
    }
    orgId = (await createOrg(runtime, asUser('owner'), 'Công ty Live Ask')).orgId;
    otherOrgId = (await createOrg(runtime, asUser('otherOrgUser'), 'Công ty Khác')).orgId;
    await sqlAdmin(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'member'), ($1, $5, 'member')`,
      [orgId, users.admin, users.recorder, users.attendee, users.outsider],
    );
  }, 300_000);

  afterAll(async () => {
    spies.forEach((s) => s.mockRestore());
    setSummaryEnabled(false);
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('grounds recorder live ask across live_line, meeting_note, meeting_brief_draft, and previous series brief facts', async () => {
    const seriesId = randomUUID();
    const prevMeetingId = await seedMeeting({
      recorder: 'recorder',
      title: 'Họp tuần trước',
      visibility: 'attendees',
      startedAt: '2026-12-17T03:00:00Z',
      status: 'ready',
      seriesId,
    });
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting_result (org_id, id, meeting_id, feature, stage, summary, decisions, tainted)
       VALUES ($1, $2, $3, 'meetings.summary', 'published', 'Đã thống nhất lộ trình.', $4::jsonb, false)`,
      [orgId, randomUUID(), prevMeetingId, JSON.stringify(['Chốt thử nghiệm gói Pro 30 ngày cho An Tâm'])],
    );

    const activeMeetingId = await seedMeeting({
      recorder: 'recorder',
      title: 'Họp chốt giá An Tâm',
      visibility: 'org',
      readers: ['attendee'],
      startedAt: '2026-12-24T03:00:00Z',
      status: 'ready',
      seriesId,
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
      [orgId, randomUUID(), activeMeetingId, '[02:15] [Giá/Chốt] Đồng ý giữ giá 120 triệu nếu ký trong tháng\n[03:00] [Việc cần làm] Gửi bản dự thảo hợp đồng'],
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
              ($1, $6, $3, 'meeting', $4, $7, 'BI-MAT-KHACH-DA-XOA không được lọt ra')`,
      [orgId, randomUUID(), users.recorder, activeMeetingId, activePartyId, randomUUID(), erasedPartyId],
    );

    // 1. Broad slash-prompt question with no direct keyword hits falls back cleanly across all 3 live sources.
    const plain = await plainAskLines(deps(), orgId, asUser('recorder'), {
      question: 'Tóm tắt nhanh những điểm chính từ đầu cuộc họp đến giờ.',
      meetingId: activeMeetingId,
      live: true,
    });
    expect(plain.lines.length).toBeGreaterThanOrEqual(4);
    expect(plain.lines.every((l) => zId.safeParse(l.segmentId).success)).toBe(true);
    expect(plain.lines.some((l) => l.segmentId === liveLineId && l.speakerLabel === 'Bản nháp trực tiếp' && l.startSeconds === 95)).toBe(true);
    expect(plain.lines.some((l) => l.speakerLabel === 'Ghi chú của tôi' && l.startSeconds === 135 && l.text.includes('120 triệu'))).toBe(true);
    expect(plain.lines.some((l) => l.speakerLabel === 'Tóm tắt trước họp' && l.text.includes('thanh toán hai đợt'))).toBe(true);
    expect(plain.lines.some((l) => l.speakerLabel === 'Tóm tắt trước họp' && l.text.includes('gói Pro 30 ngày'))).toBe(true);
    // Erased party brief draft is strictly excluded.
    expect(plain.lines.some((l) => l.text.includes('BI-MAT-KHACH-DA-XOA'))).toBe(false);

    // 2. Full runMeetingAsk(..., live: true) passes grounded lines to the model and cites sources cleanly.
    const answer = await runMeetingAsk(
      deps({
        model: answering((lines) => {
          const noteIdx = lines.find((l) => l.text.includes('120 triệu'))?.n ?? lines[0]!.n;
          const liveIdx = lines.find((l) => l.text.includes('8%'))?.n ?? lines[0]!.n;
          return [
            { text: 'Khách đề nghị chiết khấu 8% và đồng ý giữ giá 120 triệu.', cites: [liveIdx, noteIdx] },
          ];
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
    expect(answer.sentences).toHaveLength(1);
    expect(answer.sources.length).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(lastData)).not.toContain('BI-MAT-KHACH-DA-XOA');

    // 3. Recorder-only isolation (ADR-0047): attendee (explicit reader), outsider, owner, and admin get [] and 0 model calls,
    // even though the meeting visibility is 'org'.
    for (const nonRecorder of ['attendee', 'outsider', 'owner', 'admin'] as const) {
      const read = await plainAskLines(deps(), orgId, asUser(nonRecorder), {
        question: 'Chiết khấu và giá 120 triệu là gì?',
        meetingId: activeMeetingId,
        live: true,
      });
      expect(read.lines, `${nonRecorder} must receive empty lines`).toEqual([]);

      modelCalls = 0;
      const denied = await runMeetingAsk(
        deps(),
        orgId,
        asUser(nonRecorder),
        'Chiết khấu và giá 120 triệu là gì?',
        activeMeetingId,
        undefined,
        undefined,
        true,
      );
      expect(denied.state, `${nonRecorder} must get state=none`).toBe('none');
      expect(denied.hits).toEqual([]);
      expect(denied.sentences).toEqual([]);
      expect(modelCalls, `${nonRecorder} must trigger 0 model calls`).toBe(0);
    }

    // 4. Cross-org caller gets empty lines and 0 model calls.
    const crossOrg = await plainAskLines(deps(), otherOrgId, asUser('otherOrgUser'), {
      question: 'Chiết khấu 8% là gì?',
      meetingId: activeMeetingId,
      live: true,
    });
    expect(crossOrg.lines).toEqual([]);
  });

  it('fails closed when text_retention_date has expired even for the recorder', async () => {
    const expiredId = await seedMeeting({
      recorder: 'recorder',
      title: 'Họp hết hạn văn bản',
      retention: 'current_date',
    });
    await sqlAdmin(
      `INSERT INTO ludy_meetings.live_line (org_id, id, meeting_id, seq, start_seconds, end_seconds, text)
       VALUES ($1, $2, $3, 0, 10, 20, 'Nội dung đã quá hạn lưu văn bản')`,
      [orgId, randomUUID(), expiredId],
    );
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting_note (org_id, id, meeting_id, body) VALUES ($1, $2, $3, '[00:15] [Quan trọng] Ghi chú quá hạn')`,
      [orgId, randomUUID(), expiredId],
    );

    const read = await plainAskLines(deps(), orgId, asUser('recorder'), {
      question: 'Nội dung quá hạn là gì?',
      meetingId: expiredId,
      live: true,
    });
    expect(read.lines).toEqual([]);

    modelCalls = 0;
    const answer = await runMeetingAsk(
      deps(),
      orgId,
      asUser('recorder'),
      'Nội dung quá hạn là gì?',
      expiredId,
      undefined,
      undefined,
      true,
    );
    expect(answer.state).toBe('none');
    expect(modelCalls).toBe(0);
  });

  it('chunks long live_line rows (>500 chars) so tail keywords survive grounding and model citations (#12378)', async () => {
    const meetingId = await seedMeeting({
      recorder: 'recorder',
      title: 'Họp có đoạn thoại dài',
    });
    const longLineId = randomUUID();
    const filler = Array.from({ length: 120 }, (_, i) => `noidung${i}`).join(' ');
    const longText = `${filler} dieukhoanbaomat99`;
    expect(longText.length).toBeGreaterThan(1000);

    await sqlAdmin(
      `INSERT INTO ludy_meetings.live_line (org_id, id, meeting_id, seq, start_seconds, end_seconds, text)
       VALUES ($1, $2, $3, 0, 10, 20, 'Chào buổi sáng mọi người'),
              ($1, $4, $3, 1, 95, 240, $5)`,
      [orgId, randomUUID(), meetingId, longLineId, longText],
    );

    const plain = await plainAskLines(deps(), orgId, asUser('recorder'), {
      question: 'Chi tiết dieukhoanbaomat99?',
      meetingId,
      live: true,
    });
    expect(plain.lines).toHaveLength(1);
    const tailLine = plain.lines[0]!;
    expect(tailLine.text).toContain('dieukhoanbaomat99');
    expect(tailLine.text.length).toBeLessThanOrEqual(500);
    expect(tailLine.startSeconds).toBe(95);
    expect(tailLine.speakerLabel).toBe('Bản nháp trực tiếp');
    expect(tailLine.stage).toBe('draft');
    expect(zId.safeParse(tailLine.segmentId).success).toBe(true);
    expect(tailLine.segmentId).not.toBe(longLineId);

    let seenLines: Array<{ n: number; meeting: string; text: string }> = [];
    const answer = await runMeetingAsk(
      deps({
        model: answering((lines) => {
          seenLines = lines;
          const matchedLine = lines.find((l) => l.text.includes('dieukhoanbaomat99'));
          if (!matchedLine) throw new Error('expected tail chunk containing dieukhoanbaomat99');
          return [{ text: 'Ghi nhận dieukhoanbaomat99.', cites: [matchedLine.n] }];
        }),
      }),
      orgId,
      asUser('recorder'),
      'Chi tiết dieukhoanbaomat99?',
      meetingId,
      undefined,
      undefined,
      true,
    );
    expect(modelCalls).toBe(1);
    expect(seenLines.some((l) => l.text.includes('dieukhoanbaomat99') && l.text.length <= 500)).toBe(true);
    expect(answer.state).toBe('answered');
    expect(answer.sources.some((s) => s.segmentId === tailLine.segmentId && s.text.includes('dieukhoanbaomat99'))).toBe(true);
  });

  it('rejects live: true when meetingId is missing or when combined with target or window', () => {
    const meetingId = randomUUID();
    const partyId = randomUUID();
    expect(zAskInput.safeParse({ question: 'Tóm tắt nhanh', live: true }).success).toBe(false);
    expect(zAskInput.safeParse({ question: 'Tóm tắt nhanh', meetingId, target: { kind: 'party', targetId: partyId }, live: true }).success).toBe(false);
    const askWindowResult = zAskInput.safeParse({ question: 'Tóm tắt nhanh', meetingId, window: 'days30', live: true });
    expect(askWindowResult.success).toBe(false);
    if (!askWindowResult.success) {
      expect(askWindowResult.error.issues.some((issue) => issue.path.includes('window'))).toBe(true);
    }
    const linesWindowResult = zAskMeetingLinesInput.safeParse({ question: 'Tóm tắt nhanh', meetingId, window: 'days30', live: true });
    expect(linesWindowResult.success).toBe(false);
    if (!linesWindowResult.success) {
      expect(linesWindowResult.error.issues.some((issue) => issue.path.includes('window'))).toBe(true);
    }
    expect(zAskMeetingLinesInput.safeParse({ question: 'Tóm tắt nhanh', meetingId, live: true }).success).toBe(true);
  });
});
