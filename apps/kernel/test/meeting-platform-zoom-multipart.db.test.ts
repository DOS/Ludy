// SPDX-License-Identifier: AGPL-3.0-only
// End-to-end mock integration test for multi-part Zoom cloud recording import (meetings integrations C3, #3175 gap 3):
//   - Signed multi-part Zoom `recording.completed` webhook -> sweep lists M4A and MP4 multi-segment recordings ordered by `recording_start`
//     (and drops recordings exceeding ZOOM_PARTS_MAX).
//   - Real `meetings.import.start` -> background import job (`runMeetingsImport`) downloads parts sequentially through the REAL `guardedStream`
//     egress and token-host guard -> calls a mock HTTP `crove-media` `POST /join-audio` server -> stages only the joined Opus.
//   - Real `POST /api/meetings/:id/media` claims, seals, measures via mock HTTP `crove-media` `POST /measure`, records `audio_segment` +
//     `media_key` onto the meeting, marks the recording `imported`, and preserves `IMPORT_ONLY` on subsequent direct uploads.
//   - Failure and rollback cases (HTTP 404, blocked off-host redirect, truncated part body, malformed part rejected by `POST /join-audio`,
//     and segment count exceeding `ZOOM_PARTS_MAX` / `maxJoinParts`) fail cleanly without persisting partial audio or marking the recording imported.
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { kernelCommands, kernelQueries } from '@ludy/kernel';
import { IMPORT_CONSENT_NOTICE_VERSION, meetingPlatformBinding, type MeetingPlatformRecordingView } from '@ludy/kernel-contract';
import { meetingsCommands, meetingsQueries, setMeetingVideoImport } from '@ludy/mod-meetings';
import { minimalMp4, ZOOM_PARTS_MAX, ZoomMeetingPlatform, type Fetch, type MeetingPlatformAdapter } from '@ludy/channel';
import { CredentialVault, LocalDiskStore, Runtime, parseVaultKey, type BlobStore } from '@ludy/kernel-runtime';
import { MEDIA_JOIN_FRAME, MEDIA_LIMITS } from '@ludy/media-contract/extract';
import { createAuthenticator } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { mediaAudioExtractorFor } from '../src/meetings-extract.ts';
import { runMeetingsImport, type MeetingsImportJob } from '../src/meetings-import.ts';
import { runMeetingsImportSweep } from '../src/meetings-import-sweep.ts';
import { mediaMeasurerFor } from '../src/meetings-measure.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { ZOOM_WEBHOOK_PATH } from '../src/zoom-webhook.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const SECRET = 'test-only-jwt-secret-for-meeting-zoom-multipart-0123456789';
const ISSUER = 'ludy-auth';
const suite = ADMIN ? describe : describe.skip;
const SYSTEM = { type: 'system' as const, component: 'meeting-platform-zoom-multipart-test' };
const APP_URL = 'https://app.example.test';
const ZOOM_APP = { clientId: 'zoom-client-id-mp-0001', clientSecret: 'zoom-client-secret-not-real' };
const WEBHOOK_SECRET = 'zoom-webhook-secret-not-real-mp-0001';
const HOST = 'synthetic-user-id-mp-0001';
const ACCESS = 'zoom-access-not-real-mp-0001';
const REFRESH = 'zoom-refresh-not-real-mp-0001';

// Valid OggS header (>= 12 bytes) so detectMediaContainer('audio') identifies audio/ogg during sealMedia.
const JOINED_OPUS = Uint8Array.from([0x4f, 0x67, 0x67, 0x53, 0x00, 0x02, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x11, 0x22, 0x33, 0x44]);
const OTHER_OGG = Uint8Array.from([0x4f, 0x67, 0x67, 0x53, 0x00, 0x02, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x55, 0x66, 0x77, 0x88]);

const UUID_M4A = 'MMMMM11111111111111111==';
const UUID_MP4 = 'VVVVV22222222222222222==';
const UUID_FAIL_HTTP = 'FFFFF33333333333333333==';
const UUID_FAIL_OVER_LIMIT = 'OOOOO44444444444444444==';

const DAY_MS = 86_400_000;
const daysAgoIso = (days: number, time: string) => {
  const day = new Date(Date.now() - days * DAY_MS).toISOString().slice(0, 10);
  return `${day}T${time}Z`;
};

const mp4Payload = (size: number, tagByte: number): Uint8Array => {
  const out = new Uint8Array(size).fill(tagByte);
  out.set(minimalMp4());
  return out;
};

interface ZoomFileSpec {
  id: string;
  file_type: string;
  file_extension: string;
  file_size: number;
  recording_type: string;
  status: string;
  recording_start: string;
  download_url: string;
}

const m4aFile = (id: string, start: string, size: number, path: string): ZoomFileSpec => ({
  id,
  file_type: 'M4A',
  file_extension: 'M4A',
  file_size: size,
  recording_type: 'audio_only',
  status: 'completed',
  recording_start: start,
  download_url: `https://us02web.zoom.us${path}`,
});

const mp4File = (id: string, start: string, size: number, path: string): ZoomFileSpec => ({
  id,
  file_type: 'MP4',
  file_extension: 'MP4',
  file_size: size,
  recording_type: 'shared_screen_with_speaker_view',
  status: 'completed',
  recording_start: start,
  download_url: `https://us02web.zoom.us${path}`,
});

function parseFramedJoinBody(raw: Buffer): Uint8Array[] | null {
  if (raw.byteLength < MEDIA_JOIN_FRAME.countBytes) return null;
  const count = raw.readUInt32BE(0);
  let offset = MEDIA_JOIN_FRAME.countBytes;
  const parts: Uint8Array[] = [];
  for (let i = 0; i < count; i += 1) {
    if (offset + MEDIA_JOIN_FRAME.lengthBytes > raw.byteLength) return null;
    const lenBig = raw.readBigUInt64BE(offset);
    offset += MEDIA_JOIN_FRAME.lengthBytes;
    const len = Number(lenBig);
    if (!Number.isSafeInteger(len) || len < 1 || offset + len > raw.byteLength) return null;
    parts.push(new Uint8Array(raw.subarray(offset, offset + len)));
    offset += len;
  }
  if (offset !== raw.byteLength) return null;
  return parts;
}

async function listFiles(root: string, prefix = ''): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = join(root, entry.name);
    if (entry.isDirectory()) out.push(...(await listFiles(full, rel)));
    else out.push(rel);
  }
  return out;
}

interface Account {
  subject: string;
  email: string;
  session: string;
  userId: string;
}

const account = (name: string): Account => ({
  subject: randomUUID(),
  email: `${name}@mp-zoom-multipart.test`,
  session: randomUUID(),
  userId: '',
});

suite('multi-part Zoom cloud recording end-to-end import (meetings integrations C3, #3175 gap 3)', () => {
  const dbName = `ludy_test_mp_zoom_multipart_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let dir = '';
  let store: LocalDiskStore;
  let http: ReturnType<typeof createHttpApp>;
  let worker: Runtime;
  let workerDb: ReturnType<typeof createDb>;
  const vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);
  const owner = account('owner');
  const member = account('member');
  let org = { slug: '', orgId: '' };
  let connectionId = '';

  // Local HTTP mock crove-media server (/join-audio and /measure).
  let mediaServer: ReturnType<typeof serve>;
  let mediaUrl = '';
  const joinCalls: Array<{ parts: Uint8Array[] }> = [];
  const measureCalls: Uint8Array[] = [];
  let joinFailureOverride: { status: number; code: string; error: string } | null = null;

  // Local HTTP mock Zoom download server (exercised through real guardedStream).
  let downloadServer: Server;
  let downloadPort = 0;
  const downloadRequests: Array<{ host: string; path: string; authorization: string | undefined }> = [];
  let openDownloadStreams = 0;
  let maxOpenDownloadStreams = 0;

  const partBytesMap = new Map<string, Uint8Array>([
    ['/rec/download/m4a-p1', mp4Payload(2400, 11)],
    ['/rec/download/m4a-p2', mp4Payload(3200, 22)],
    ['/rec/download/m4a-p3', mp4Payload(1800, 33)],
    ['/rec/download/mp4-p1', mp4Payload(2600, 44)],
    ['/rec/download/mp4-p2', mp4Payload(3400, 55)],
    ['/rec/download/fail-p1', mp4Payload(2000, 66)],
  ]);

  // Override per-meeting files on the Zoom REST API stub (for simulating state changes between list and import).
  const freshMeetingOverride = new Map<string, ZoomFileSpec[]>();

  const m4aListedMeeting = () => ({
    uuid: UUID_M4A,
    id: 82000000001,
    host_id: HOST,
    topic: 'Họp sản phẩm (3 phần âm thanh)',
    start_time: daysAgoIso(2, '10:00:00'),
    duration: 45,
    // Intentionally out of chronological order, and with file ids that sort the other way round (a-end < b-middle < c-start), so only recording_start gives the right order: a sort by id (or a join in listed order) joins the parts wrongly and fails below (#5872).
    recording_files: [
      m4aFile('rec-a-end', daysAgoIso(2, '10:30:00'), 1800, '/rec/download/m4a-p3-listed'),
      m4aFile('rec-c-start', daysAgoIso(2, '10:00:00'), 2400, '/rec/download/m4a-p1-listed'),
      m4aFile('rec-b-middle', daysAgoIso(2, '10:15:00'), 3200, '/rec/download/m4a-p2-listed'),
    ],
  });

  const mp4ListedMeeting = () => ({
    uuid: UUID_MP4,
    id: 82000000002,
    host_id: HOST,
    topic: 'Demo màn hình (2 phần video)',
    start_time: daysAgoIso(3, '09:00:00'),
    duration: 30,
    // Video-only multi-part recording listed out of order, its ids sorting the other way round from its times (a-end < b-start), as above (#5872).
    recording_files: [
      mp4File('vid-a-end', daysAgoIso(3, '09:15:00'), 3400, '/rec/download/mp4-p2-listed'),
      mp4File('vid-b-start', daysAgoIso(3, '09:00:00'), 2600, '/rec/download/mp4-p1-listed'),
    ],
  });

  const failHttpListedMeeting = () => ({
    uuid: UUID_FAIL_HTTP,
    id: 82000000003,
    host_id: HOST,
    topic: 'Cuộc họp lỗi tải phần 2',
    start_time: daysAgoIso(4, '08:00:00'),
    duration: 20,
    recording_files: [
      m4aFile('fail-2', daysAgoIso(4, '08:10:00'), 2000, '/rec/download/fail-p2-listed'),
      m4aFile('fail-1', daysAgoIso(4, '08:00:00'), 2000, '/rec/download/fail-p1-listed'),
    ],
  });

  const overLimitListedMeeting = () => ({
    uuid: UUID_FAIL_OVER_LIMIT,
    id: 82000000004,
    host_id: HOST,
    topic: 'Cuộc họp quá số đoạn cho phép',
    start_time: daysAgoIso(5, '07:00:00'),
    duration: 90,
    recording_files: Array.from({ length: ZOOM_PARTS_MAX + 1 }, (_, i) =>
      m4aFile(`over-${i + 1}`, daysAgoIso(5, `07:${String(i * 5).padStart(2, '0')}:00`), 1500, `/rec/download/over-${i + 1}`),
    ),
  });

  const zoomApiCalls: Array<{ url: string; authorization: string | undefined }> = [];
  const zoomFetch: Fetch = async (url, init) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    zoomApiCalls.push({ url, authorization: headers.authorization });
    if (url === 'https://zoom.us/oauth/token') {
      return new Response(
        JSON.stringify({
          access_token: ACCESS,
          refresh_token: REFRESH,
          expires_in: 3599,
          scope: 'cloud_recording:read:list_user_recordings user:read:user',
        }),
        { status: 200 },
      );
    }
    if (url === 'https://api.zoom.us/v2/users/me') {
      return new Response(JSON.stringify({ id: HOST, display_name: 'Minh Tran', email: 'minh.zoom@example.test' }), { status: 200 });
    }
    if (url.startsWith('https://api.zoom.us/v2/users/me/recordings?')) {
      const meetings = [m4aListedMeeting(), mp4ListedMeeting(), failHttpListedMeeting(), overLimitListedMeeting()];
      return new Response(JSON.stringify({ total_records: meetings.length, meetings }), { status: 200 });
    }
    const fresh = (meeting: { uuid: string; recording_files: ZoomFileSpec[] }, pathMap: Record<string, string>) => ({
      ...meeting,
      recording_files: meeting.recording_files.map((f) => ({
        ...f,
        download_url: `https://us02web.zoom.us${pathMap[f.id] ?? f.download_url.replace('https://us02web.zoom.us', '').replace('-listed', '')}`,
      })),
    });
    if (url === `https://api.zoom.us/v2/meetings/${encodeURIComponent(UUID_M4A)}/recordings`) {
      const files = freshMeetingOverride.get(UUID_M4A);
      if (files) return new Response(JSON.stringify({ uuid: UUID_M4A, recording_files: files }), { status: 200 });
      return new Response(
        JSON.stringify(
          fresh(m4aListedMeeting(), {
            'rec-c-start': '/rec/download/m4a-p1',
            // Part 2 uses a same-provider redirect to cdn.zoom.us to verify redirectHeaders: 'same-host' strips Authorization.
            'rec-b-middle': '/rec/download/m4a-p2-redir',
            'rec-a-end': '/rec/download/m4a-p3',
          }),
        ),
        { status: 200 },
      );
    }
    if (url === `https://api.zoom.us/v2/meetings/${encodeURIComponent(UUID_MP4)}/recordings`) {
      const files = freshMeetingOverride.get(UUID_MP4);
      if (files) return new Response(JSON.stringify({ uuid: UUID_MP4, recording_files: files }), { status: 200 });
      return new Response(
        JSON.stringify(
          fresh(mp4ListedMeeting(), {
            'vid-b-start': '/rec/download/mp4-p1',
            'vid-a-end': '/rec/download/mp4-p2',
          }),
        ),
        { status: 200 },
      );
    }
    if (url === `https://api.zoom.us/v2/meetings/${encodeURIComponent(UUID_FAIL_HTTP)}/recordings`) {
      const files = freshMeetingOverride.get(UUID_FAIL_HTTP);
      if (files) return new Response(JSON.stringify({ uuid: UUID_FAIL_HTTP, recording_files: files }), { status: 200 });
      return new Response(
        JSON.stringify(
          fresh(failHttpListedMeeting(), {
            'fail-1': '/rec/download/fail-p1',
            'fail-2': '/rec/download/fail-404',
          }),
        ),
        { status: 200 },
      );
    }
    return new Response('{}', { status: 404 });
  };

  const baseAdapter = new ZoomMeetingPlatform(ZOOM_APP, { fetch: zoomFetch });
  const jobAdapter: MeetingPlatformAdapter = {
    provider: 'zoom',
    hosts: baseAdapter.hosts,
    list: (credential, since, signal) => baseAdapter.list(credential, since, signal),
    prepareDownload: async (credential, recordingId, format, signal) => {
      const download = await baseAdapter.prepareDownload(credential, recordingId, format, signal);
      return { ...download, url: download.url.replace('https://us02web.zoom.us', `http://us02web.zoom.us:${downloadPort}`) };
    },
    prepareParts: async (credential, recordingId, format, signal) => {
      const parts = await baseAdapter.prepareParts(credential, recordingId, format, signal);
      return parts.map((part) => ({
        ...part,
        url: part.url.replace('https://us02web.zoom.us', `http://us02web.zoom.us:${downloadPort}`),
      }));
    },
  };

  const RESOLVE_MAP: Record<string, string> = {
    'us02web.zoom.us': '127.0.0.1',
    'cdn.zoom.us': '127.0.0.1',
    'evil.example.test': '127.0.0.1',
  };

  const sent: MeetingsImportJob[] = [];
  const sweep = () =>
    runMeetingsImportSweep({
      runtime: worker,
      workerDb,
      broker: vault,
      store,
      adapters: { zoom: jobAdapter },
      send: async (job: MeetingsImportJob) => void sent.push(job),
    } as never);

  const runJob = (job: MeetingsImportJob, retryCount = 0, adapterOverride?: MeetingPlatformAdapter) =>
    runMeetingsImport(
      {
        runtime: worker,
        broker: vault,
        store,
        adapters: { zoom: adapterOverride ?? jobAdapter },
        extractor: mediaAudioExtractorFor(mediaUrl),
        streamOptions: {
          resolve: async (host: string) => {
            const address = RESOLVE_MAP[host];
            if (!address) throw new Error(`ENOTFOUND ${host}`);
            return [{ address, family: 4 }];
          },
          allowed: (address: string) => address === '127.0.0.1',
          anyPort: true,
          httpsOnly: false,
          timeoutMs: 5000,
        },
      },
      job,
      { retryCount, retryLimit: 3 },
    );

  const sqlAdmin = async <R extends pg.QueryResultRow = pg.QueryResultRow>(text: string, params: unknown[] = []) => {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await c.query<R>(text, params);
    } finally {
      await c.end();
    }
  };

  const tokenFor = (who: Account, mfa = false) => {
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({
      role: 'authenticated',
      email: who.email,
      session_id: who.session,
      aal: 'aal1',
      is_anonymous: false,
      ...(mfa ? { aal: 'aal2', amr: [{ method: 'totp', timestamp: now }] } : {}),
    })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(who.subject)
      .setIssuer(ISSUER)
      .setAudience('authenticated')
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(new TextEncoder().encode(SECRET));
  };

  async function rpc(path: string, who: Account, input: unknown, options: { slug?: string | null; mfa?: boolean } = {}) {
    const slug = options.slug === undefined ? org.slug : options.slug;
    const response = await http.request(`/api/rpc/${path}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${await tokenFor(who, options.mfa)}`,
        'content-type': 'application/json',
        ...(slug ? { 'x-ludy-org': slug } : {}),
      },
      body: JSON.stringify(input === undefined ? {} : { json: input }),
    });
    const body = (await response.json().catch(() => null)) as ({ json?: unknown } & Record<string, unknown>) | null;
    return { status: response.status, body: (body && 'json' in body ? body.json : body) as Record<string, unknown> };
  }

  let eventTs = Date.now();
  async function postZoomWebhook(payload: Record<string, unknown>, signatureOverride?: string) {
    eventTs += 1;
    const body = JSON.stringify({ event_ts: eventTs, ...payload });
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = signatureOverride ?? `v0=${createHmac('sha256', WEBHOOK_SECRET).update(`v0:${timestamp}:${body}`).digest('hex')}`;
    return http.request(ZOOM_WEBHOOK_PATH, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-zm-signature': signature,
        'x-zm-request-timestamp': timestamp,
      },
      body,
    });
  }

  async function claimAudioImport(meetingId: string, importId: string) {
    const response = await http.request(`/api/meetings/${meetingId}/media`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${await tokenFor(member)}`,
        'content-type': 'application/json',
        'x-ludy-org': org.slug,
      },
      body: JSON.stringify({ importId, kind: 'audio' }),
    });
    return { status: response.status, body: (await response.json().catch(() => null)) as Record<string, unknown> | null };
  }

  async function directUploadAudio(meetingId: string) {
    const response = await http.request(`/api/meetings/${meetingId}/media?kind=audio`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${await tokenFor(member)}`,
        'x-ludy-org': org.slug,
        'content-type': 'audio/ogg',
        'content-length': String(OTHER_OGG.byteLength),
      },
      body: new Uint8Array(OTHER_OGG),
    });
    return { status: response.status, body: (await response.json().catch(() => null)) as Record<string, unknown> | null };
  }

  const recordings = async () => ((await rpc('meetingPlatform/recordings', member, {})) as unknown as { body: MeetingPlatformRecordingView[] }).body;
  const rowOf = async (id: string) =>
    (
      await sqlAdmin<{ status: string; error_code: string | null; staging_key: string | null; meeting_id: string | null }>(
        'SELECT status, error_code, staging_key, meeting_id FROM ludy_kernel.meeting_platform_recording WHERE id = $1',
        [id],
      )
    ).rows[0];
  const idOf = async (externalId: string) =>
    (await sqlAdmin<{ id: string }>('SELECT id FROM ludy_kernel.meeting_platform_recording WHERE connection_id = $1 AND external_id = $2', [connectionId, externalId])).rows[0]?.id as string;
  const syncedAt = async () =>
    (await sqlAdmin<{ last_synced_at: Date | null }>('SELECT last_synced_at FROM ludy_kernel.meeting_platform_connection WHERE id = $1', [connectionId])).rows[0]?.last_synced_at ?? null;
  const audioSegmentCount = async (meetingId: string) =>
    Number((await sqlAdmin<{ n: string }>('SELECT count(*) AS n FROM ludy_meetings.audio_segment WHERE meeting_id = $1', [meetingId])).rows[0]?.n ?? '0');
  const videoCount = async (meetingId: string) =>
    Number((await sqlAdmin<{ n: string }>('SELECT count(*) AS n FROM ludy_meetings.meeting_video WHERE meeting_id = $1', [meetingId])).rows[0]?.n ?? '0');
  const mediaKeyCount = async (meetingId: string) =>
    Number((await sqlAdmin<{ n: string }>('SELECT count(*) AS n FROM ludy_meetings.media_key WHERE meeting_id = $1', [meetingId])).rows[0]?.n ?? '0');

  const startImport = (recordingId: string) =>
    rpc('meetings/importStart', member, {
      recordingId,
      language: 'vi',
      visibility: 'attendees',
      consentMethod: 'platform_notice',
      consentNoticeVersion: IMPORT_CONSENT_NOTICE_VERSION,
      consentConfirmed: true,
    });

  const jobFor = async (recordingId: string) => {
    await sweep();
    return sent.filter((j) => j.orgId === org.orgId && j.id === recordingId).at(-1) as MeetingsImportJob;
  };

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'ludy-zoom-multipart-'));
    store = new LocalDiskStore(dir);

    // 1. Start mock HTTP crove-media server (/join-audio, /measure).
    const mediaApp = new Hono();
    mediaApp.post('/join-audio', async (c) => {
      const raw = Buffer.from(await c.req.arrayBuffer());
      const parts = parseFramedJoinBody(raw);
      if (!parts) {
        return c.json({ ok: false, code: 'bad_request', error: 'Malformed join-audio body' }, 400);
      }
      joinCalls.push({ parts });
      if (joinFailureOverride) {
        const failure = joinFailureOverride;
        return c.json({ ok: false, code: failure.code, error: failure.error }, failure.status as 413 | 422 | 500);
      }
      return c.json(
        {
          ok: true,
          result: {
            durationSeconds: 2400,
            format: 'opus',
            channels: 1,
            sampleRate: 48000,
            bitrateKbps: 24,
            audioBase64: Buffer.from(JOINED_OPUS).toString('base64'),
          },
        },
        200,
      );
    });
    mediaApp.post('/measure', async (c) => {
      const bytes = new Uint8Array(await c.req.arrayBuffer());
      measureCalls.push(bytes);
      return c.json(
        {
          ok: true,
          result: {
            durationSeconds: 2400,
            format: 'ogg',
            hasAudio: true,
            hasVideo: false,
            audioCodec: 'opus',
            audioChannels: 1,
            audioSampleRate: 48000,
            videoCodec: null,
            videoWidth: null,
            videoHeight: null,
          },
        },
        200,
      );
    });
    mediaServer = serve({ fetch: mediaApp.fetch, port: 0, hostname: '127.0.0.1' });
    await new Promise<void>((resolve) => mediaServer.on('listening', resolve));
    const mediaAddress = mediaServer.address() as AddressInfo;
    mediaUrl = `http://127.0.0.1:${mediaAddress.port}`;

    // 2. Start mock HTTP Zoom download server (served through guardedStream).
    downloadServer = createServer((req, res) => {
      const host = String(req.headers.host ?? '').split(':')[0] ?? '';
      const path = req.url ?? '/';
      downloadRequests.push({ host, path, authorization: req.headers.authorization });

      if (path === '/rec/download/m4a-p2-redir') {
        res.writeHead(302, { location: `http://cdn.zoom.us:${downloadPort}/rec/download/m4a-p2` });
        res.end();
        return;
      }
      if (path === '/rec/download/to-evil') {
        res.writeHead(302, { location: `http://evil.example.test:${downloadPort}/rec/steal` });
        res.end();
        return;
      }
      if (path === '/rec/download/fail-404') {
        res.writeHead(404, { 'content-length': '2' });
        res.end('{}');
        return;
      }
      if (path === '/rec/download/truncated') {
        // Declares 2000 bytes but closes after 600 bytes to test short-stream rollback.
        const partial = mp4Payload(2000, 77).subarray(0, 600);
        res.writeHead(200, { 'content-type': 'audio/mp4', 'content-length': '2000' });
        res.end(partial);
        return;
      }

      const body = partBytesMap.get(path);
      if (!body) {
        res.writeHead(404);
        res.end();
        return;
      }

      openDownloadStreams += 1;
      maxOpenDownloadStreams = Math.max(maxOpenDownloadStreams, openDownloadStreams);
      let closed = false;
      const closeStream = () => {
        if (closed) return;
        closed = true;
        openDownloadStreams = Math.max(0, openDownloadStreams - 1);
      };
      res.on('close', closeStream);
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(body.byteLength) });
      const mid = Math.ceil(body.byteLength / 2);
      res.write(body.subarray(0, mid));
      setImmediate(() => {
        if (!res.writableEnded) {
          res.end(body.subarray(mid), closeStream);
        }
      });
    });
    await new Promise<void>((resolve) => downloadServer.listen(0, '127.0.0.1', resolve));
    downloadPort = (downloadServer.address() as AddressInfo).port;

    // 3. Provision isolated PostgreSQL DB and HTTP/worker runtimes with real meetingsCommands.
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const login = (username: string, password: string) => {
      const url = new URL(adminUrl);
      url.username = username;
      url.password = password;
      return url.toString();
    };
    const appUrl = login('ludy_app', 'test-app-pw');
    const pool = createPool({ connectionString: appUrl, max: 4 });
    const workerPool = createPool({ connectionString: login('ludy_worker', 'test-worker-pw'), max: 4 });
    pools.push(pool, workerPool);

    const db = createDb(pool);
    workerDb = createDb(workerPool);
    const defs = {
      commands: [...kernelCommands, ...meetingsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...meetingsQueries],
    };
    const api = new Runtime(db, { manifests: TEST_MANIFESTS, sessions: createSessionStatusSource('off'), stepUp: 'required' }).register(defs);
    worker = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register(defs);

    const config = loadConfig({
      DATABASE_URL: appUrl,
      AUTH_JWT_SECRET: SECRET,
      AUTH_ISSUER: ISSUER,
      AUTH_SESSION_CHECK: 'off',
      MIGRATIONS_DIR: MIGRATIONS,
      WEB_DIST: '/nonexistent',
    });
    setMeetingVideoImport(true);
    http = createHttpApp({
      config,
      runtime: api,
      store: store as BlobStore,
      broker: vault,
      mediaMeasurer: mediaMeasurerFor(mediaUrl),
      mediaExtractor: mediaAudioExtractorFor(mediaUrl),
      authenticate: createAuthenticator(config, db),
      pool,
      aiEnabled: false,
      channels: { broker: vault, publicUrl: APP_URL, meetingPlatforms: { zoom: baseAdapter } } as never,
      zoomWebhook: { secretToken: WEBHOOK_SECRET },
    });

    for (const who of [owner, member]) who.userId = String((await rpc('me/get', who, undefined, { slug: null })).body?.userId);
    const created = await rpc('org/create', owner, { name: 'Công ty Zoom Đa Đoạn', idempotencyKey: randomUUID() }, { slug: null });
    org = { slug: String(created.body?.slug), orgId: String(created.body?.orgId) };
    const invite = await rpc('org/invite', owner, { email: member.email, role: 'member' }, { mfa: true });
    expect((await rpc('invites/accept', member, { token: String(invite.body?.acceptPath).split('#')[1] }, { slug: null })).status).toBe(200);

    const started = await rpc('meetingPlatform/connectStart', member, { provider: 'zoom' });
    expect(started.status).toBe(200);
    const finished = await rpc('meetingPlatform/connectFinish', member, {
      provider: 'zoom',
      state: started.body.state,
      code: 'code-not-real-mp-0001',
    });
    expect(finished.status).toBe(200);
    connectionId = String(finished.body?.connectionId);

    const sealed = await worker.query<{ keyId: string; envelope: string; externalAccount: string }>(
      'kernel.meeting_platform.credential',
      { connectionId },
      { actor: SYSTEM, orgId: org.orgId },
    );
    expect(sealed.externalAccount).toBe(HOST);
    const secret = JSON.parse(vault.open({ keyId: sealed.keyId, envelope: Buffer.from(sealed.envelope, 'base64') }, meetingPlatformBinding(org.orgId, 'zoom', HOST)));
    expect(secret).toMatchObject({ accessToken: ACCESS, refreshToken: REFRESH });
  }, 300_000);

  afterEach(() => {
    joinFailureOverride = null;
    freshMeetingOverride.clear();
    joinCalls.length = 0;
    measureCalls.length = 0;
    downloadRequests.length = 0;
    openDownloadStreams = 0;
    maxOpenDownloadStreams = 0;
  });

  afterAll(async () => {
    setMeetingVideoImport(false);
    await Promise.all(pools.map((p) => p.end()));
    if (downloadServer) {
      await new Promise<void>((resolve) => downloadServer.close(() => resolve()));
    }
    if (mediaServer) {
      (mediaServer as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
      await new Promise<void>((resolve) => mediaServer.close(() => resolve()));
    }
    await rm(dir, { recursive: true, force: true });
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('handles a signed multi-part Zoom recording.completed webhook, lists M4A/MP4 multi-segment recordings ordered by recording_start, and excludes > ZOOM_PARTS_MAX', async () => {
    // Seed a prior sync timestamp first so the signed webhook visibly clears last_synced_at.
    expect((await sweep()).failures).toBe(0);
    expect(await syncedAt()).not.toBeNull();

    // Forged signature is rejected with 401 and leaves last_synced_at intact.
    const forged = await postZoomWebhook(
      {
        event: 'recording.completed',
        payload: {
          account_id: 'acct-mp-0001',
          object: {
            uuid: UUID_M4A,
            host_id: HOST,
            recording_files: m4aListedMeeting().recording_files,
          },
        },
      },
      'v0=0000',
    );
    expect(forged.status).toBe(401);
    expect(await syncedAt()).not.toBeNull();

    // Valid signed multi-part recording.completed webhook rings the doorbell and clears last_synced_at.
    const signed = await postZoomWebhook({
      event: 'recording.completed',
      payload: {
        account_id: 'acct-mp-0001',
        object: {
          uuid: UUID_M4A,
          host_id: HOST,
          recording_files: m4aListedMeeting().recording_files,
        },
      },
    });
    expect(signed.status).toBe(200);
    expect(await signed.json()).toEqual({ ok: true });
    expect(await syncedAt()).toBeNull();

    // Sweep lists recordings through the real Zoom adapter.
    zoomApiCalls.length = 0;
    expect(await sweep()).toMatchObject({ failures: 0, listed: 1 });
    expect(zoomApiCalls.some((c) => c.url.startsWith('https://api.zoom.us/v2/users/me/recordings?') && c.authorization === `Bearer ${ACCESS}`)).toBe(true);

    const rows = await recordings();
    const byId = new Map(
      (await sqlAdmin<{ id: string; external_id: string }>('SELECT id, external_id FROM ludy_kernel.meeting_platform_recording WHERE connection_id = $1', [connectionId])).rows.map((r) => [
        r.id,
        r.external_id,
      ]),
    );
    // Newest first; the 9-part recording (> ZOOM_PARTS_MAX) is excluded from offered suggestions.
    expect(rows.map((r) => [byId.get(r.id), r.status, r.hasAudio, r.hasVideo, r.sizeBytes])).toEqual([
      [UUID_M4A, 'suggested', true, false, 7400],
      [UUID_MP4, 'suggested', false, true, 6000],
      [UUID_FAIL_HTTP, 'suggested', true, false, 4000],
    ]);
    expect(rows.some((r) => byId.get(r.id) === UUID_FAIL_OVER_LIMIT)).toBe(false);
    // No part bytes downloaded before the member clicks import.
    expect(downloadRequests).toEqual([]);
    expect(joinCalls).toEqual([]);
  });

  it('runs meetings.import.start -> sequential guarded downloads -> mock POST /join-audio -> seals & records M4A joined audio with IMPORT_ONLY preserved', async () => {
    const m4aId = await idOf(UUID_M4A);
    const started = await startImport(m4aId);
    expect(started.status).toBe(200);
    const meetingId = String(started.body.meetingId);
    expect(await rowOf(m4aId)).toMatchObject({ status: 'importing', meeting_id: meetingId });

    // IMPORT_ONLY blocks direct manual media upload while importing.
    const earlyUpload = await directUploadAudio(meetingId);
    expect(earlyUpload.status).toBe(403);
    expect(earlyUpload.body?.code).toBe('IMPORT_ONLY');
    expect(measureCalls.map((m) => [...m])).toEqual([[...OTHER_OGG]]);

    // Worker sweep hands off the job -> runMeetingsImport downloads parts sequentially through real guardedStream and joins via POST /join-audio.
    const job = await jobFor(m4aId);
    expect(job).toMatchObject({ id: m4aId, provider: 'zoom', externalId: UUID_M4A, hasAudio: true, sizeBytes: 7400 });
    expect(await runJob(job)).toBe('staged');
    expect(measureCalls).toHaveLength(1);

    // Verify sequential download order (p1 -> p2-redir -> cdn p2 -> p3), one open connection at a time, and Authorization stripped on CDN redirect hop.
    expect(maxOpenDownloadStreams).toBe(1);
    expect(downloadRequests).toEqual([
      { host: 'us02web.zoom.us', path: '/rec/download/m4a-p1', authorization: `Bearer ${ACCESS}` },
      { host: 'us02web.zoom.us', path: '/rec/download/m4a-p2-redir', authorization: `Bearer ${ACCESS}` },
      { host: 'cdn.zoom.us', path: '/rec/download/m4a-p2', authorization: undefined },
      { host: 'us02web.zoom.us', path: '/rec/download/m4a-p3', authorization: `Bearer ${ACCESS}` },
    ]);

    // Verify mock crove-media POST /join-audio received all 3 parts in recording_start chronological order.
    expect(joinCalls).toHaveLength(1);
    expect(joinCalls[0]?.parts).toEqual([
      partBytesMap.get('/rec/download/m4a-p1'),
      partBytesMap.get('/rec/download/m4a-p2'),
      partBytesMap.get('/rec/download/m4a-p3'),
    ]);

    // Staging key holds only the joined Opus; no temporary sealed parts remain under tmp/.
    const stagedRow = await rowOf(m4aId);
    expect(stagedRow).toMatchObject({ status: 'staged', meeting_id: meetingId });
    expect([...(await store.get(stagedRow!.staging_key!))]).toEqual([...JOINED_OPUS]);
    expect((await listFiles(dir)).filter((f) => f.startsWith('tmp/'))).toEqual([]);

    // Member claims & seals via POST /api/meetings/:id/media -> measures via POST /measure -> records audio_segment + media_key.
    const claimed = await claimAudioImport(meetingId, m4aId);
    expect(claimed.status).toBe(200);
    expect(claimed.body).toMatchObject({ fileId: expect.any(String) });
    expect(measureCalls.map((m) => [...m])).toEqual([[...OTHER_OGG], [...JOINED_OPUS]]);

    expect(await rowOf(m4aId)).toMatchObject({ status: 'imported', staging_key: null, error_code: null, meeting_id: meetingId });
    expect(await audioSegmentCount(meetingId)).toBe(1);
    expect(await mediaKeyCount(meetingId)).toBe(1);
    expect((await sqlAdmin<{ ended: boolean }>('SELECT ended_at IS NOT NULL AS ended FROM ludy_meetings.meeting WHERE id = $1', [meetingId])).rows[0]?.ended).toBe(true);
    await expect(store.get(stagedRow!.staging_key!)).rejects.toThrow();

    // IMPORT_ONLY remains enforced on additional direct media uploads after import completion.
    const postUpload = await directUploadAudio(meetingId);
    expect(postUpload.status).toBe(403);
    expect(postUpload.body?.code).toBe('IMPORT_ONLY');
    expect(await audioSegmentCount(meetingId)).toBe(1);
  });

  it('imports a multi-segment MP4 video recording end-to-end through POST /join-audio and records only audio with IMPORT_ONLY preserved', async () => {
    const mp4Id = await idOf(UUID_MP4);
    const started = await startImport(mp4Id);
    expect(started.status).toBe(200);
    const meetingId = String(started.body.meetingId);

    const job = await jobFor(mp4Id);
    expect(job).toMatchObject({ id: mp4Id, provider: 'zoom', externalId: UUID_MP4, hasAudio: false, hasVideo: true, sizeBytes: 6000 });
    expect(await runJob(job)).toBe('staged');

    expect(maxOpenDownloadStreams).toBe(1);
    expect(downloadRequests).toEqual([
      { host: 'us02web.zoom.us', path: '/rec/download/mp4-p1', authorization: `Bearer ${ACCESS}` },
      { host: 'us02web.zoom.us', path: '/rec/download/mp4-p2', authorization: `Bearer ${ACCESS}` },
    ]);
    expect(joinCalls).toHaveLength(1);
    expect(joinCalls[0]?.parts).toEqual([
      partBytesMap.get('/rec/download/mp4-p1'),
      partBytesMap.get('/rec/download/mp4-p2'),
    ]);

    const claimed = await claimAudioImport(meetingId, mp4Id);
    expect(claimed.status).toBe(200);
    expect(measureCalls.map((m) => [...m])).toEqual([[...JOINED_OPUS]]);
    expect(await rowOf(mp4Id)).toMatchObject({ status: 'imported', staging_key: null, meeting_id: meetingId });
    expect(await audioSegmentCount(meetingId)).toBe(1);
    expect(await videoCount(meetingId)).toBe(0);
    expect(await mediaKeyCount(meetingId)).toBe(1);

    const postUpload = await directUploadAudio(meetingId);
    expect(postUpload.status).toBe(403);
    expect(postUpload.body?.code).toBe('IMPORT_ONLY');
    expect(await audioSegmentCount(meetingId)).toBe(1);
  });

  it('fails cleanly without persisting partial audio or marking imported when a part fails HTTP 404, redirects off-host, truncates, fails /join-audio, or exceeds segment limits', async () => {
    const failId = await idOf(UUID_FAIL_HTTP);

    const assertFailedCleanly = async (meetingId: string, expectedErrorCode: string) => {
      const row = await rowOf(failId);
      expect(row).toMatchObject({ status: 'failed', error_code: expectedErrorCode, staging_key: null, meeting_id: meetingId });
      expect(await audioSegmentCount(meetingId)).toBe(0);
      expect(await mediaKeyCount(meetingId)).toBe(0);
      expect((await listFiles(dir)).filter((f) => f.startsWith('tmp/') || f.startsWith('staging/'))).toEqual([]);
    };

    // 1. Part 2 returns HTTP 404 -> permanent recording_gone failure, POST /join-audio never called, zero partial audio persisted.
    const try404 = await startImport(failId);
    expect(try404.status).toBe(200);
    const meeting404 = String(try404.body.meetingId);
    expect(await runJob(await jobFor(failId))).toBe('failed');
    expect(downloadRequests.map((r) => r.path)).toEqual(['/rec/download/fail-p1', '/rec/download/fail-404']);
    expect(joinCalls).toEqual([]);
    await assertFailedCleanly(meeting404, 'recording_gone');

    // 2. Part 2 redirects to evil.example.test -> guardedStream blocks off-host redirect before connecting -> platform_refused.
    downloadRequests.length = 0;
    freshMeetingOverride.set(UUID_FAIL_HTTP, [
      m4aFile('fail-1', daysAgoIso(4, '08:00:00'), 2000, '/rec/download/fail-p1'),
      m4aFile('fail-2', daysAgoIso(4, '08:10:00'), 2000, '/rec/download/to-evil'),
    ]);
    const tryEvil = await startImport(failId);
    expect(tryEvil.status).toBe(200);
    const meetingEvil = String(tryEvil.body.meetingId);
    expect(await runJob(await jobFor(failId))).toBe('failed');
    expect(downloadRequests.some((r) => r.host === 'evil.example.test')).toBe(false);
    expect(joinCalls).toEqual([]);
    await assertFailedCleanly(meetingEvil, 'platform_refused');
    // Previous empty meeting from failed try 404 was cleaned up on retry.
    expect((await sqlAdmin<{ n: string }>('SELECT count(*) AS n FROM ludy_meetings.meeting WHERE id = $1', [meeting404])).rows[0]?.n).toBe('0');

    // 3. Part 2 body is truncated short of its declared Content-Length -> guardedStream throws EgressError('network'),
    // which classify() treats as retryable 'platform_unavailable' and settles cleanly at the final attempt.
    downloadRequests.length = 0;
    freshMeetingOverride.set(UUID_FAIL_HTTP, [
      m4aFile('fail-1', daysAgoIso(4, '08:00:00'), 2000, '/rec/download/fail-p1'),
      m4aFile('fail-2', daysAgoIso(4, '08:10:00'), 2000, '/rec/download/truncated'),
    ]);
    const tryTruncated = await startImport(failId);
    expect(tryTruncated.status).toBe(200);
    const meetingTruncated = String(tryTruncated.body.meetingId);
    expect(await runJob(await jobFor(failId), 3)).toBe('failed');
    expect(joinCalls).toEqual([]);
    await assertFailedCleanly(meetingTruncated, 'platform_unavailable');

    // 4. Mock POST /join-audio rejects corrupted part with 422 malformed_media -> fails cleanly as invalid_media.
    freshMeetingOverride.set(UUID_FAIL_HTTP, [
      m4aFile('fail-1', daysAgoIso(4, '08:00:00'), 2400, '/rec/download/m4a-p1'),
      m4aFile('fail-2', daysAgoIso(4, '08:10:00'), 3200, '/rec/download/m4a-p2'),
    ]);
    joinFailureOverride = { status: 422, code: 'malformed_media', error: 'corrupted segment' };
    const tryBadMedia = await startImport(failId);
    expect(tryBadMedia.status).toBe(200);
    const meetingBadMedia = String(tryBadMedia.body.meetingId);
    expect(await runJob(await jobFor(failId))).toBe('failed');
    expect(joinCalls).toHaveLength(1);
    await assertFailedCleanly(meetingBadMedia, 'invalid_media');

    // 5. Recording expands past ZOOM_PARTS_MAX / MEDIA_LIMITS.maxJoinParts before import runs -> refused without downloading or joining.
    joinFailureOverride = null;
    joinCalls.length = 0;
    downloadRequests.length = 0;
    const overAdapter: MeetingPlatformAdapter = {
      ...jobAdapter,
      prepareParts: async () =>
        Array.from({ length: MEDIA_LIMITS.maxJoinParts + 1 }, (_, i) => ({
          url: `http://us02web.zoom.us:${downloadPort}/rec/download/m4a-p1`,
          headers: { authorization: `Bearer ${ACCESS}` },
          format: 'audio' as const,
          hosts: ['us02web.zoom.us'],
          hostSuffixes: ['zoom.us'],
          sizeBytes: 2400 + i,
        })),
    };
    const tryOverLimit = await startImport(failId);
    expect(tryOverLimit.status).toBe(200);
    const meetingOverLimit = String(tryOverLimit.body.meetingId);
    expect(await runJob(await jobFor(failId), 0, overAdapter)).toBe('failed');
    expect(downloadRequests).toEqual([]);
    expect(joinCalls).toEqual([]);
    await assertFailedCleanly(meetingOverLimit, 'invalid_media');

    // Discarding the empty failed meeting cleans it up cleanly.
    const discarded = await rpc('meetings/importDiscardEmpty', member, { recordingId: failId });
    expect(discarded.status).toBe(200);
    expect(discarded.body).toEqual({ removed: 1 });
    expect((await sqlAdmin<{ n: string }>('SELECT count(*) AS n FROM ludy_meetings.meeting WHERE id = $1', [meetingOverLimit])).rows[0]?.n).toBe('0');
  });
});
