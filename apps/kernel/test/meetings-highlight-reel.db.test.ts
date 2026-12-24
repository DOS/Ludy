// SPDX-License-Identifier: AGPL-3.0-only
// Real PostgreSQL DB and RLS tests for multi-meeting Highlight Reels (meetings.highlight.list_reel, #12393):
// verifies tenant isolation, attendees-only exclusion, viewer and non-user actor denial, published-only transcript
// segments (never draft) with live redaction reflection, text/audio/video retention expiry, scope filtering
// (party, deal, project, meetingIds, mineOnly, private project fail-closed), bounded caps + truncated flag,
// deterministic ordering, zero raw media URLs/storage keys/tickets/emails in payload, and sensitive audit logging.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  HIGHLIGHT_REEL_CAPTIONS_MAX,
  HIGHLIGHT_REEL_DEFAULT_CLIP_SECONDS,
  HIGHLIGHT_REEL_QUOTE_MAX,
  HIGHLIGHT_REEL_SPEAKER_MAX,
  zHighlightReelInput,
  type Deal,
  type HighlightAdded,
  type HighlightReel,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { meetingsCommands, meetingsQueries } from '@ludy/mod-meetings';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

describe('zHighlightReelInput validation (#12393)', () => {
  const idA = randomUUID();
  const idB = randomUUID();

  it('requires targetKind and targetId together and rejects combining with meetingIds', () => {
    expect(zHighlightReelInput.safeParse({}).success).toBe(true);
    expect(zHighlightReelInput.safeParse({ targetKind: 'party', targetId: idA }).success).toBe(true);
    expect(zHighlightReelInput.safeParse({ meetingIds: [idA, idB] }).success).toBe(true);
    expect(zHighlightReelInput.safeParse({ targetKind: 'party' }).success).toBe(false);
    expect(zHighlightReelInput.safeParse({ targetId: idA }).success).toBe(false);
    expect(
      zHighlightReelInput.safeParse({ targetKind: 'deal', targetId: idA, meetingIds: [idB] }).success,
    ).toBe(false);
    expect(zHighlightReelInput.safeParse({ meetingIds: [] }).success).toBe(false);
    expect(zHighlightReelInput.safeParse({ limit: 0 }).success).toBe(false);
    expect(zHighlightReelInput.safeParse({ limit: 51 }).success).toBe(false);
  });
});

suite('Highlight Reels on PostgreSQL (#12393)', () => {
  const dbName = `ludy_test_highlight_reel_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let rt: Runtime;
  let orgId = '';
  let orgOtherId = '';
  const users: Record<string, string> = {};
  const NAMES: Record<string, string> = {
    owner: 'Chu Cong Ty',
    rec: 'Pham Quang Minh',
    lan: 'Tran Thi Lan',
    other: 'Nguoi Khong Doc',
    viewer: 'Tai Khoan Chi Xem',
    outsider: 'Nguoi Org Khac',
  };

  const asUser = (who: string) => ({ type: 'user' as const, userId: users[who] as string, aal: 'aal1' as const });
  const exec = <T>(who: string, name: string, input: unknown, targetOrg = orgId) =>
    rt.execute<T>(name, input, { actor: asUser(who), orgId: targetOrg });
  const query = <T>(who: string, name: string, input: unknown, targetOrg = orgId) =>
    rt.query<T>(name, input, { actor: asUser(who), orgId: targetOrg });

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

  interface SeedMeetingOptions {
    org?: string;
    recorder?: string;
    title: string;
    visibility?: 'attendees' | 'org';
    readers?: string[];
    startedAt?: string | null;
    lengthSeconds?: number | null;
    audioDaysOffset?: number;
    textDaysOffset?: number | null;
    withAudio?: boolean;
    withVideo?: boolean;
    videoDaysOffset?: number;
  }

  async function seedMeeting(opts: SeedMeetingOptions): Promise<string> {
    const targetOrg = opts.org ?? orgId;
    const recorder = opts.recorder ?? 'rec';
    const id = randomUUID();
    const audioOffset = opts.audioDaysOffset ?? 30;
    const textOffset = opts.textDaysOffset === undefined ? 365 : opts.textDaysOffset;
    const lengthSeconds = opts.lengthSeconds === undefined ? 600 : opts.lengthSeconds;
    const startedAt = opts.startedAt === undefined ? '2026-12-01T03:00:00Z' : opts.startedAt;

    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting (
         org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id, visibility,
         status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version,
         audio_retention_date, text_retention_date
       )
       VALUES (
         $1, $2, $3, 'vi', $4::timestamptz, $4::timestamptz + interval '30 minutes', $5, $6, $7,
         'ready', 'told_at_start', $6, now(), '1.0',
         current_date + ($8::int),
         CASE WHEN $9::int IS NULL THEN NULL ELSE current_date + ($9::int) END
       )`,
      [targetOrg, id, opts.title, startedAt, lengthSeconds, users[recorder], opts.visibility ?? 'attendees', audioOffset, textOffset],
    );

    for (const reader of opts.readers ?? []) {
      await sqlAdmin(
        'INSERT INTO ludy_meetings.meeting_reader (org_id, id, meeting_id, user_id) VALUES ($1, $2, $3, $4)',
        [targetOrg, randomUUID(), id, users[reader]],
      );
    }

    if (opts.withAudio) {
      const sha = randomUUID().replaceAll('-', '').padEnd(64, 'a');
      const fileId = randomUUID();
      await sqlAdmin(
        `INSERT INTO ludy_kernel.file (org_id, id, sha256, storage_key, filename, content_type, size_bytes, source)
         VALUES ($1, $2, $3, $4, 'secret-audio.opus', 'audio/ogg', 100, 'meeting_audio')`,
        [targetOrg, fileId, sha, `org/${targetOrg}/${sha}`],
      );
      await sqlAdmin(
        `INSERT INTO ludy_meetings.audio_segment (org_id, id, meeting_id, file_id, segment_order, start_offset_seconds, length_seconds)
         VALUES ($1, $2, $3, $4, 0, 0, 600)`,
        [targetOrg, randomUUID(), id, fileId],
      );
    }

    if (opts.withVideo) {
      const sha = randomUUID().replaceAll('-', '').padEnd(64, 'b');
      const fileId = randomUUID();
      const videoOffset = opts.videoDaysOffset ?? 14;
      await sqlAdmin(
        `INSERT INTO ludy_kernel.file (org_id, id, sha256, storage_key, filename, content_type, size_bytes, source)
         VALUES ($1, $2, $3, $4, 'secret-video.webm', 'video/webm', 200, 'meeting_video')`,
        [targetOrg, fileId, sha, `org/${targetOrg}/${sha}`],
      );
      await sqlAdmin(
        `INSERT INTO ludy_meetings.meeting_video (org_id, id, meeting_id, file_id, length_seconds, video_retention_date)
         VALUES ($1, $2, $3, $4, 600, current_date + ($5::int))`,
        [targetOrg, randomUUID(), id, fileId, videoOffset],
      );
    }

    return id;
  }

  async function addSegment(
    meetingId: string,
    startSeconds: number,
    endSeconds: number,
    text: string,
    stage: 'draft' | 'published' = 'published',
    speakerLabel = 'Nguoi noi 1',
    targetOrg = orgId,
  ): Promise<string> {
    const res = await sqlAdmin<{ id: string }>(
      `INSERT INTO ludy_meetings.transcript_segment (org_id, meeting_id, start_seconds, end_seconds, speaker_label, text, stage)
       VALUES ($1, $2, $3::numeric, $4::numeric, $5, $6, $7::text)
       RETURNING id`,
      [targetOrg, meetingId, startSeconds, endSeconds, speakerLabel, text, stage],
    );
    return res.rows[0]!.id;
  }

  const mark = (who: string, meetingId: string, startSeconds: number, endSeconds = startSeconds, targetOrg = orgId) =>
    exec<HighlightAdded>(who, 'meetings.highlight.add', { meetingId, startSeconds, endSeconds }, targetOrg);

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

    const login = new URL(adminUrl);
    login.username = 'ludy_app';
    login.password = 'test-app-pw';
    pool = createPool({ connectionString: login.toString(), max: 4 });
    const db = createDb(pool);

    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...crmCommands, ...meetingsCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries, ...meetingsQueries, ...projectsQueries],
    });

    for (const key of Object.keys(NAMES)) {
      users[key] = await upsertIdentity(db, {
        issuer: 'reel-test',
        subject: key,
        email: `${key}@reel-secret.test`,
        name: NAMES[key] as string,
      });
    }

    orgId = (await createOrg(rt, asUser('owner'), 'Cong ty Reel A')).orgId;
    orgOtherId = (await createOrg(rt, asUser('outsider'), 'Cong ty Reel B')).orgId;

    await sqlAdmin(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'member'), ($1, $5, 'viewer')`,
      [orgId, users.rec, users.lan, users.other, users.viewer],
    );
  }, 300_000);

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('enforces RLS, tenant isolation, viewer/non-user denial, published-only segments, redaction reflection, and sensitive audit', async () => {
    const visibleMeeting = await seedMeeting({
      title: 'Hop chot ke hoach Q4',
      visibility: 'attendees',
      readers: ['lan'],
      startedAt: '2026-12-10T02:00:00Z',
      withAudio: true,
      withVideo: true,
    });
    const segId1 = await addSegment(visibleMeeting, 10, 16, 'Chot gia 15 trieu voi khach hang.', 'published', 'Chi Lan');
    await addSegment(visibleMeeting, 16, 23, 'Giao hang truoc ngay 20 thang 12.', 'published', 'Anh Minh');
    // Draft segment in the same second window must NEVER appear in the reel.
    await addSegment(visibleMeeting, 12, 14, 'BI MAT BAN NHAP KHONG DUOC LO', 'draft', 'Draft Speaker');

    const secretMeeting = await seedMeeting({
      title: 'Hop luong noi bo chi recorder doc',
      visibility: 'attendees',
      readers: [],
      startedAt: '2026-12-11T02:00:00Z',
      withAudio: true,
    });
    await addSegment(secretMeeting, 5, 12, 'Bi mat muc luong rieng tu.', 'published', 'Giam doc');

    const otherOrgMeeting = await seedMeeting({
      org: orgOtherId,
      recorder: 'outsider',
      title: 'Hop cua cong ty khac',
      visibility: 'org',
      startedAt: '2026-12-12T02:00:00Z',
      withAudio: true,
    });
    await addSegment(otherOrgMeeting, 8, 15, 'Du lieu cua to chuc khac.', 'published', 'Outsider', orgOtherId);

    const hVisible = await mark('rec', visibleMeeting, 10, 16);
    await mark('rec', secretMeeting, 5, 5);
    await mark('outsider', otherOrgMeeting, 8, 8, orgOtherId);

    // Reader `lan` sees only `visibleMeeting`, never `secretMeeting` or `otherOrgMeeting`.
    const lanReel = await query<HighlightReel>('lan', 'meetings.highlight.list_reel', {});
    expect(lanReel.truncated).toBe(false);
    expect(lanReel.items).toHaveLength(1);
    const clip = lanReel.items[0]!;
    expect(clip).toMatchObject({
      highlightId: hVisible.highlightId,
      meetingId: visibleMeeting,
      meetingTitle: 'Hop chot ke hoach Q4',
      startSeconds: 10,
      endSeconds: 16,
      clipEndSeconds: 23,
      speakerLabel: 'Chi Lan',
      mine: false,
      markedBy: NAMES.rec,
      hasAudio: true,
      hasVideo: true,
      durationSeconds: 600,
    });
    expect(clip.quote).toContain('Chot gia 15 trieu');
    expect(clip.quote).toContain('Giao hang truoc ngay 20');
    expect(clip.quote).not.toContain('BI MAT BAN NHAP');
    expect(clip.captionSegments.map((s) => s.text)).toEqual([
      'Chot gia 15 trieu voi khach hang.',
      'Giao hang truoc ngay 20 thang 12.',
    ]);

    // Serialized payload must NEVER leak emails, storage keys, raw media URLs, or tickets.
    const serialized = JSON.stringify(lanReel);
    expect(serialized).not.toContain('@reel-secret.test');
    expect(serialized).not.toContain(`org/${orgId}/`);
    expect(serialized).not.toContain('secret-audio');
    expect(serialized).not.toContain('secret-video');
    expect(serialized).not.toContain('/api/meetings/');
    expect(serialized).not.toContain('ticket');

    // Non-reader member and org owner (not in attendees list) must NOT see attendees-only meetings.
    const otherReel = await query<HighlightReel>('other', 'meetings.highlight.list_reel', {});
    expect(otherReel.items.map((i) => i.meetingId)).not.toContain(visibleMeeting);
    expect(otherReel.items.map((i) => i.meetingId)).not.toContain(secretMeeting);

    const ownerReel = await query<HighlightReel>('owner', 'meetings.highlight.list_reel', {});
    expect(ownerReel.items.map((i) => i.meetingId)).not.toContain(visibleMeeting);
    expect(ownerReel.items.map((i) => i.meetingId)).not.toContain(secretMeeting);

    // Viewer role is denied.
    await expect(query('viewer', 'meetings.highlight.list_reel', {})).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // Non-user actors (agent and system) are denied.
    await expect(
      rt.query('meetings.highlight.list_reel', {}, { actor: { type: 'agent', agentId: randomUUID(), runId: randomUUID() }, orgId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      rt.query('meetings.highlight.list_reel', {}, { actor: { type: 'system', component: 'reel-test' }, orgId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // Live redaction on published segment is immediately reflected in the reel.
    await sqlAdmin('UPDATE ludy_meetings.transcript_segment SET text = $3 WHERE org_id = $1 AND id = $2', [
      orgId,
      segId1,
      '[DA CHE] gia voi khach hang.',
    ]);
    const afterRedact = await query<HighlightReel>('lan', 'meetings.highlight.list_reel', {
      meetingIds: [visibleMeeting],
    });
    expect(afterRedact.items[0]!.quote).toContain('[DA CHE]');
    expect(afterRedact.items[0]!.quote).not.toContain('15 trieu');

    // Sensitive read audit row exists with scope metadata and ZERO transcript text or meeting titles.
    const auditRows = await sqlAdmin<{ detail: Record<string, unknown>; actor_id: string | null }>(
      `SELECT detail, actor_id
         FROM ludy_kernel.audit_event
        WHERE org_id = $1
          AND command = 'meetings.highlight.list_reel'
          AND actor_id = $2
        ORDER BY occurred_at DESC, id DESC`,
      [orgId, users.lan],
    );
    expect(auditRows.rows.length).toBeGreaterThanOrEqual(2);
    const latestDetail = auditRows.rows[0]!.detail;
    expect(latestDetail).toMatchObject({ scope: 'meetings', mine_only: 'false' });
    const auditText = JSON.stringify(auditRows.rows);
    expect(auditText).not.toContain('Chot gia');
    expect(auditText).not.toContain('Giao hang');
    expect(auditText).not.toContain('Hop chot ke hoach Q4');
  });

  it('filters by party, deal, project, meetingIds, mineOnly, deterministic order, and fails closed on private projects', async () => {
    const partyId = (
      await sqlAdmin<{ id: string }>(
        "INSERT INTO ludy_kernel.party (org_id, name, kind) VALUES ($1, 'Cong ty Khach Reel', 'organization') RETURNING id",
        [orgId],
      )
    ).rows[0]!.id;
    await exec('rec', 'crm.pipeline.setup', {});
    const dealId = (
      await exec<Deal>('rec', 'crm.deal.create', {
        partyId,
        title: 'Co hoi Reel',
        amount: '25000000',
        expectedClose: '2026-12-31',
      })
    ).id;
    const openProjectId = (
      await exec<{ projectId: string }>('rec', 'projects.project.create', {
        name: 'Du an Cong Khai Reel',
        visibility: 'org',
      })
    ).projectId;
    const privateProjectId = (
      await exec<{ projectId: string }>('other', 'projects.project.create', {
        name: 'Du an Rieng Tu Reel',
        visibility: 'private',
        memberUserIds: [],
      })
    ).projectId;

    const olderMeeting = await seedMeeting({
      title: 'Hop cu hon',
      visibility: 'org',
      startedAt: '2026-11-01T02:00:00Z',
    });
    const newerMeeting = await seedMeeting({
      title: 'Hop moi hon',
      visibility: 'org',
      startedAt: '2026-12-20T02:00:00Z',
    });
    await addSegment(olderMeeting, 20, 26, 'Doan cu 20s.', 'published', 'A');
    await addSegment(olderMeeting, 5, 11, 'Doan cu 5s.', 'published', 'A');
    await addSegment(newerMeeting, 15, 22, 'Doan moi 15s.', 'published', 'B');

    await exec('rec', 'meetings.link.add', { meetingId: olderMeeting, kind: 'party', targetId: partyId });
    await exec('rec', 'meetings.link.add', { meetingId: newerMeeting, kind: 'party', targetId: partyId });
    await exec('rec', 'meetings.link.add', { meetingId: newerMeeting, kind: 'deal', targetId: dealId });
    await exec('rec', 'meetings.link.add', { meetingId: olderMeeting, kind: 'project', targetId: openProjectId });

    // Private project linked by `other` to an org-visible meeting: `lan` must get empty reel (fail closed).
    const otherMeeting = await seedMeeting({
      recorder: 'other',
      title: 'Hop gan du an rieng',
      visibility: 'org',
      startedAt: '2026-12-21T02:00:00Z',
    });
    await addSegment(otherMeeting, 3, 9, 'Doan trong du an rieng.', 'published', 'C');
    await exec('other', 'meetings.link.add', { meetingId: otherMeeting, kind: 'project', targetId: privateProjectId });
    await mark('other', otherMeeting, 3, 3);

    const hOlder20 = await mark('rec', olderMeeting, 20, 20);
    const hOlder5 = await mark('lan', olderMeeting, 5, 5);
    const hNewer15 = await mark('rec', newerMeeting, 15, 15);

    // Party reel: newerMeeting first, then olderMeeting with startSeconds ASC (5 before 20).
    const partyReel = await query<HighlightReel>('lan', 'meetings.highlight.list_reel', {
      targetKind: 'party',
      targetId: partyId,
    });
    expect(partyReel.items.map((i) => i.highlightId)).toEqual([
      hNewer15.highlightId,
      hOlder5.highlightId,
      hOlder20.highlightId,
    ]);
    expect(partyReel.items[1]).toMatchObject({ mine: true, markedBy: null });
    expect(partyReel.items[0]).toMatchObject({ mine: false, markedBy: NAMES.rec });

    // Deal reel: only newerMeeting.
    const dealReel = await query<HighlightReel>('lan', 'meetings.highlight.list_reel', {
      targetKind: 'deal',
      targetId: dealId,
    });
    expect(dealReel.items.map((i) => i.highlightId)).toEqual([hNewer15.highlightId]);

    // Open project reel: only olderMeeting.
    const projectReel = await query<HighlightReel>('lan', 'meetings.highlight.list_reel', {
      targetKind: 'project',
      targetId: openProjectId,
    });
    expect(projectReel.items.map((i) => i.highlightId)).toEqual([hOlder5.highlightId, hOlder20.highlightId]);

    // Private project of `other`: `lan` gets empty reel (never confirms linked meetings).
    const deniedProjectReel = await query<HighlightReel>('lan', 'meetings.highlight.list_reel', {
      targetKind: 'project',
      targetId: privateProjectId,
    });
    expect(deniedProjectReel).toEqual({ items: [], truncated: false });

    // mineOnly filter for `lan` on party scope: returns only hOlder5.
    const mineReel = await query<HighlightReel>('lan', 'meetings.highlight.list_reel', {
      targetKind: 'party',
      targetId: partyId,
      mineOnly: true,
    });
    expect(mineReel.items.map((i) => i.highlightId)).toEqual([hOlder5.highlightId]);

    // Explicit meetingIds filter.
    const selectedReel = await query<HighlightReel>('lan', 'meetings.highlight.list_reel', {
      meetingIds: [olderMeeting],
    });
    expect(selectedReel.items.map((i) => i.highlightId)).toEqual([hOlder5.highlightId, hOlder20.highlightId]);
  });

  it('enforces text/audio/video retention expiry, bounded caps, truncated flag, and default clipEndSeconds fallback', async () => {
    // 1. Text-expired meeting must be excluded completely.
    const textExpired = await seedMeeting({
      title: 'Hop het han van ban',
      visibility: 'org',
      textDaysOffset: -1,
      audioDaysOffset: 30,
      withAudio: true,
    });
    await addSegment(textExpired, 10, 15, 'Van ban da het han.', 'published', 'A');
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting_highlight (org_id, meeting_id, created_by, start_seconds, end_seconds)
       VALUES ($1, $2, $3, 10, 10)`,
      [orgId, textExpired, users.rec],
    );

    // 2. Audio-expired and video-expired meeting returns text-only clip (hasAudio: false, hasVideo: false).
    const mediaExpired = await seedMeeting({
      title: 'Hop het han am thanh va video',
      visibility: 'org',
      lengthSeconds: 18,
      audioDaysOffset: -1,
      textDaysOffset: 30,
      withAudio: true,
      withVideo: true,
      videoDaysOffset: -1,
    });
    // Zero published segments at highlight anchor (e.g. re-transcribed/removed): clipEndSeconds falls back to min(start + 15, duration).
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting_highlight (org_id, meeting_id, created_by, start_seconds, end_seconds)
       VALUES ($1, $2, $3, 10, 10)`,
      [orgId, mediaExpired, users.rec],
    );

    const expiryReel = await query<HighlightReel>('lan', 'meetings.highlight.list_reel', {
      meetingIds: [textExpired, mediaExpired],
    });
    expect(expiryReel.items).toHaveLength(1);
    expect(expiryReel.items[0]).toMatchObject({
      meetingId: mediaExpired,
      hasAudio: false,
      hasVideo: false,
      startSeconds: 10,
      clipEndSeconds: Math.min(10 + HIGHLIGHT_REEL_DEFAULT_CLIP_SECONDS, 18),
      quote: '',
      captionSegments: [],
    });

    // 3. Bounded caps: >20 covered segments capped to 20 captions while clipEndSeconds reflects true last covered end,
    // quote <= 500 chars, speakerLabel <= 80 chars, and limit + 1 triggers truncated: true.
    const denseMeeting = await seedMeeting({
      title: 'Hop co nhieu dong trich dan',
      visibility: 'org',
      lengthSeconds: 1200,
    });
    const longSpeaker = 'S'.repeat(HIGHLIGHT_REEL_SPEAKER_MAX);
    const longText = 'Noi dung dai '.repeat(80);
    for (let i = 0; i < 25; i += 1) {
      await addSegment(denseMeeting, i * 10, i * 10 + 9, `${i}: ${longText}`, 'published', longSpeaker);
    }
    await mark('rec', denseMeeting, 0, 240);
    await mark('rec', denseMeeting, 10, 10);
    await mark('rec', denseMeeting, 20, 20);

    const cappedReel = await query<HighlightReel>('lan', 'meetings.highlight.list_reel', {
      meetingIds: [denseMeeting],
      limit: 2,
    });
    expect(cappedReel.truncated).toBe(true);
    expect(cappedReel.items).toHaveLength(2);
    const first = cappedReel.items[0]!;
    expect(first.captionSegments).toHaveLength(HIGHLIGHT_REEL_CAPTIONS_MAX);
    // True max end_seconds across all 25 covered segments (segment 24 ends at 249s).
    expect(first.clipEndSeconds).toBe(249);
    expect(first.quote.length).toBeLessThanOrEqual(HIGHLIGHT_REEL_QUOTE_MAX);
    expect((first.speakerLabel ?? '').length).toBeLessThanOrEqual(HIGHLIGHT_REEL_SPEAKER_MAX);
  });
});
