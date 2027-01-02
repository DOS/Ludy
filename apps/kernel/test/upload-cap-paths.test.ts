// SPDX-License-Identifier: AGPL-3.0-only
// Per-org daily upload cap (#7263): every remaining member upload path asks kernel.file.upload.admit before writing
// a blob, refuses with UPLOAD_LIMIT_REACHED and stores nothing when over cap, and fails closed; server-fetched
// meeting platform imports (importId) are not counted against the member upload cap.
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { ORG_HEADER } from '@ludy/kernel-contract';
import { BlobNotFoundError, DomainError, sha256Hex, type BlobStore, type CredentialBroker, type Runtime } from '@ludy/kernel-runtime';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import type { AuthUser } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { Hono } from 'hono';
import { ConcurrencyLimiter } from '../src/concurrency.ts';
import { handleConversationOutboundAttachmentUpload } from '../src/conversation-outbound-media.ts';
import { handleHrCvExtractUpload } from '../src/hr-cv-http.ts';
import { createHttpApp } from '../src/http.ts';
import { handleMailAttachmentUpload } from '../src/mail-attachments-http.ts';
import { handleMeetingTranscriptExtractUpload } from '../src/meeting-transcript-extract-http.ts';
import { mountMessengerAttachmentRoutes } from '../src/messenger-attachments-http.ts';
import { handleNoteAttachmentUpload } from '../src/note-attachments.ts';
import { handleEnexImportUpload } from '../src/note-imports.ts';
import {
  handleProjectCommsAttachmentUpload,
  handleProjectDrawingRevisionUpload,
  handleProjectEquipmentPhotoUpload,
  handleProjectProofRevisionUpload,
  handleProjectPunchItemPhotoUpload,
  handleProjectSiteLogPhotoUpload,
  handleProjectTaskAttachmentUpload,
} from '../src/project-attachments.ts';

const SECRET = 'test-only-jwt-secret-for-upload-cap-paths-7263-0123456789abcdef';
const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const TINY_PNG_BYTES = Uint8Array.from(Buffer.from(TINY_PNG_BASE64, 'base64'));
const SAMPLE_PDF = new TextEncoder().encode('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n');
const SAMPLE_OGG = Buffer.concat([Buffer.from([0x4f, 0x67, 0x67, 0x53, 0x00, 0x02]), Buffer.alloc(128, 0x61)]);

const REFUSED = new DomainError(
  'UPLOAD_LIMIT_REACHED',
  429,
  'Tổ chức đã tải lên đủ 10240 MB trong 24 giờ qua; hãy thử lại sau 3 giờ',
  { rule: 'upload_bytes_per_day', limitMb: 10240, usedMb: 10240, retryAfterSeconds: 10_800 },
);

function makeUser(overrides: Partial<AuthUser> = {}): AuthUser {
  return {
    userId: randomUUID(),
    email: 'member@example.com',
    name: 'Member',
    aal: 'aal1',
    sessionId: randomUUID(),
    mfaAt: null,
    ...overrides,
  };
}

function makeMemoryStore() {
  const putCalls: string[] = [];
  const blobs = new Map<string, Uint8Array>();
  const store: BlobStore & { putCalls: string[]; blobs: Map<string, Uint8Array> } = {
    putCalls,
    blobs,
    async put(key, bytes) {
      putCalls.push(key);
      const copy = new Uint8Array(bytes);
      blobs.set(key, copy);
      return `content:${sha256Hex(copy)}`;
    },
    async get(key) {
      const found = blobs.get(key);
      if (!found) throw new BlobNotFoundError(key);
      return found;
    },
    async delete(key) {
      blobs.delete(key);
    },
  };
  return store;
}

function makeMultipartRequest(url: string, bytes: Uint8Array, filename: string, mime: string): Request {
  const form = new FormData();
  form.append('file', new File([new Uint8Array(bytes)], filename, { type: mime }));
  return new Request(url, { method: 'POST', body: form });
}

describe('per-org upload cap on remaining member upload paths (#7263)', () => {
  it('project-attachments.ts: task attachment upload refuses UPLOAD_LIMIT_REACHED before storing and fails closed', async () => {
    const store = makeMemoryStore();
    const executed: Array<{ name: string; input: unknown }> = [];
    const runtime = {
      execute: vi.fn(async (name: string, input: unknown) => {
        executed.push({ name, input });
        if (name === 'kernel.file.upload.admit') throw REFUSED;
        throw new Error(`unexpected command: ${name}`);
      }),
    } as unknown as Runtime;

    await expect(
      handleProjectTaskAttachmentUpload({
        runtime,
        store,
        user: makeUser(),
        orgId: randomUUID(),
        projectId: randomUUID(),
        projectTaskId: randomUUID(),
        req: makeMultipartRequest('https://ludy.test/api/projects/attachments', SAMPLE_PDF, 'spec.pdf', 'application/pdf'),
      }),
    ).rejects.toMatchObject({ code: 'UPLOAD_LIMIT_REACHED', status: 429 });

    expect(store.putCalls).toEqual([]);
    expect(executed).toEqual([{ name: 'kernel.file.upload.admit', input: { sizeBytes: SAMPLE_PDF.byteLength } }]);
  });

  it('project-attachments.ts: comms attachment upload refuses UPLOAD_LIMIT_REACHED before storing', async () => {
    const store = makeMemoryStore();
    const executed: Array<{ name: string; input: unknown }> = [];
    const runtime = {
      execute: vi.fn(async (name: string, input: unknown) => {
        executed.push({ name, input });
        if (name === 'kernel.file.upload.admit') throw REFUSED;
        throw new Error(`unexpected command: ${name}`);
      }),
    } as unknown as Runtime;

    await expect(
      handleProjectCommsAttachmentUpload({
        runtime,
        store,
        user: makeUser(),
        orgId: randomUUID(),
        projectId: randomUUID(),
        threadId: randomUUID(),
        messageId: randomUUID(),
        req: makeMultipartRequest('https://ludy.test/api/projects/comms/attachments', SAMPLE_PDF, 'brief.pdf', 'application/pdf'),
      }),
    ).rejects.toMatchObject({ code: 'UPLOAD_LIMIT_REACHED', status: 429 });

    expect(store.putCalls).toEqual([]);
    expect(executed).toEqual([{ name: 'kernel.file.upload.admit', input: { sizeBytes: SAMPLE_PDF.byteLength } }]);
  });

  it('note-attachments.ts: note attachment upload refuses UPLOAD_LIMIT_REACHED before storing', async () => {
    const store = makeMemoryStore();
    const executed: Array<{ name: string; input: unknown }> = [];
    const runtime = {
      execute: vi.fn(async (name: string, input: unknown) => {
        executed.push({ name, input });
        if (name === 'kernel.file.upload.admit') throw REFUSED;
        throw new Error(`unexpected command: ${name}`);
      }),
    } as unknown as Runtime;

    await expect(
      handleNoteAttachmentUpload({
        runtime,
        store,
        user: makeUser(),
        orgId: randomUUID(),
        noteId: randomUUID(),
        req: makeMultipartRequest('https://ludy.test/api/notes/attachments', SAMPLE_PDF, 'note.pdf', 'application/pdf'),
      }),
    ).rejects.toMatchObject({ code: 'UPLOAD_LIMIT_REACHED', status: 429 });

    expect(store.putCalls).toEqual([]);
    expect(executed).toEqual([{ name: 'kernel.file.upload.admit', input: { sizeBytes: SAMPLE_PDF.byteLength } }]);
  });

  it('mail-attachments-http.ts: an email file refuses UPLOAD_LIMIT_REACHED, a bad name and an overfull draft before storing (#14033)', async () => {
    const store = makeMemoryStore();
    const execute = vi.fn();
    const admitUploadBytes = vi.fn(async () => {
      throw REFUSED;
    });
    const upload = (filename: string, remainingBytes: number) =>
      handleMailAttachmentUpload({
        runtime: { query: vi.fn(async () => ({ mailboxId: randomUUID(), remainingBytes })), execute } as unknown as Runtime,
        store,
        user: makeUser(),
        orgId: randomUUID(),
        messageId: randomUUID(),
        draftVersion: '1',
        req: makeMultipartRequest('https://ludy.test/api/mail/drafts/x/attachments', SAMPLE_PDF, filename, 'application/pdf'),
        admitUploadBytes,
      });

    await expect(upload(`${'a'.repeat(600)}.pdf`, 1024)).rejects.toMatchObject({ code: 'VALIDATION', status: 422 });
    await expect(upload('bao-gia.pdf', 10)).rejects.toMatchObject({ code: 'MAIL_ATTACHMENT_TOO_LARGE', status: 413 });
    expect(admitUploadBytes).not.toHaveBeenCalled();
    await expect(upload('bao-gia.pdf', 1024)).rejects.toMatchObject({ code: 'UPLOAD_LIMIT_REACHED', status: 429 });
    expect(store.putCalls).toEqual([]);
    expect(execute).not.toHaveBeenCalled();
  });

  it('note-imports.ts: .enex import with attachment refuses UPLOAD_LIMIT_REACHED before writing any blob', async () => {
    const store = makeMemoryStore();
    const executed: Array<{ name: string; input: unknown }> = [];
    const runtime = {
      execute: vi.fn(async (name: string, input: unknown) => {
        executed.push({ name, input });
        if (name === 'kernel.file.upload.admit') throw REFUSED;
        throw new Error(`unexpected command: ${name}`);
      }),
    } as unknown as Runtime;

    const enex = `<?xml version="1.0" encoding="UTF-8"?>
<en-export export-date="20261201T000000Z" application="Evernote">
  <note>
    <title>Imported note</title>
    <content><![CDATA[<?xml version="1.0" encoding="UTF-8"?><en-note>Hello</en-note>]]></content>
    <created>20261201T000000Z</created>
    <updated>20261201T000000Z</updated>
    <resource>
      <data encoding="base64">${TINY_PNG_BASE64}</data>
      <mime>image/png</mime>
      <resource-attributes><file-name>pixel.png</file-name></resource-attributes>
    </resource>
  </note>
</en-export>`;
    const req = makeMultipartRequest(
      'https://ludy.test/api/notes/imports/enex',
      new TextEncoder().encode(enex),
      'export.enex',
      'application/xml',
    );

    await expect(
      handleEnexImportUpload({
        runtime,
        store,
        user: makeUser(),
        orgId: randomUUID(),
        req,
      }),
    ).rejects.toMatchObject({ code: 'UPLOAD_LIMIT_REACHED', status: 429 });

    expect(store.putCalls).toEqual([]);
    expect(executed).toEqual([{ name: 'kernel.file.upload.admit', input: { sizeBytes: TINY_PNG_BYTES.byteLength } }]);
  });

  it('hr-cv-http.ts: HR CV upload refuses UPLOAD_LIMIT_REACHED before storing tmp blob', async () => {
    const store = makeMemoryStore();
    const executed: Array<{ name: string; input: unknown }> = [];
    const runtime = {
      query: vi.fn(async (name: string) => {
        if (name === 'hr.recruiting.cv_extract.authorize') return { ok: true };
        throw new Error(`unexpected query: ${name}`);
      }),
      execute: vi.fn(async (name: string, input: unknown) => {
        executed.push({ name, input });
        if (name === 'kernel.file.upload.admit') throw REFUSED;
        throw new Error(`unexpected command: ${name}`);
      }),
    } as unknown as Runtime;

    await expect(
      handleHrCvExtractUpload({
        runtime,
        store,
        user: makeUser({ mfaAt: 1 }),
        orgId: randomUUID(),
        req: makeMultipartRequest('https://ludy.test/api/hr/recruiting/cv-extract', SAMPLE_PDF, 'cv.pdf', 'application/pdf'),
        cvAi: { aiEnabled: false, reader: null, budget: new DraftBudget({ perUserPerMinute: 5, perOrgPerMinute: 10 }) },
        waitMs: 0,
        runInAiScope: <T>(fn: () => Promise<T>) => fn(),
      }),
    ).rejects.toMatchObject({ code: 'UPLOAD_LIMIT_REACHED', status: 429 });

    expect(store.putCalls).toEqual([]);
    expect(executed).toEqual([{ name: 'kernel.file.upload.admit', input: { sizeBytes: SAMPLE_PDF.byteLength } }]);
  });

  it('meeting-transcript-extract-http.ts: transcript extract upload refuses UPLOAD_LIMIT_REACHED before storing tmp blob', async () => {
    const store = makeMemoryStore();
    const executed: Array<{ name: string; input: unknown }> = [];
    const runtime = {
      query: vi.fn(async (name: string) => {
        if (name === 'meetings.transcript_extract.authorize') return { ok: true };
        throw new Error(`unexpected query: ${name}`);
      }),
      execute: vi.fn(async (name: string, input: unknown) => {
        executed.push({ name, input });
        if (name === 'kernel.file.upload.admit') throw REFUSED;
        throw new Error(`unexpected command: ${name}`);
      }),
    } as unknown as Runtime;

    await expect(
      handleMeetingTranscriptExtractUpload({
        runtime,
        store,
        user: makeUser(),
        orgId: randomUUID(),
        req: makeMultipartRequest('https://ludy.test/api/meetings/transcript-extract', SAMPLE_PDF, 'transcript.pdf', 'application/pdf'),
        waitMs: 0,
      }),
    ).rejects.toMatchObject({ code: 'UPLOAD_LIMIT_REACHED', status: 429 });

    expect(store.putCalls).toEqual([]);
    expect(executed).toEqual([{ name: 'kernel.file.upload.admit', input: { sizeBytes: SAMPLE_PDF.byteLength } }]);
  });

  it('rpc.ts: sign.template.installStarter and sign.depositProfile.upsert (VietQR PNG) refuse UPLOAD_LIMIT_REACHED before writing blobs', async () => {
    const orgId = randomUUID();
    const user = makeUser();
    const store = makeMemoryStore();
    const executed: Array<{ name: string; input: Record<string, unknown> }> = [];
    const runtime = {
      installed: () => true,
      appOn: async () => true,
      modules: () => ['kernel', 'sign'],
      forUser: async () => [{ orgId, slug: 'acme', name: 'Acme', role: 'owner' }],
      query: vi.fn(async (name: string) => {
        if (name === 'kernel.org.get') {
          return {
            name: 'Cong ty Acme',
            role: 'owner',
            taxCode: '0312345678',
            address: '123 Le Loi, TP.HCM',
            members: [{ userId: user.userId, displayName: 'Owner', role: 'owner' }],
          };
        }
        throw new Error(`unexpected query: ${name}`);
      }),
      execute: vi.fn(async (name: string, input: Record<string, unknown>) => {
        executed.push({ name, input });
        if (name === 'kernel.file.upload.admit') throw REFUSED;
        throw new Error(`unexpected command: ${name}`);
      }),
    } as unknown as Runtime;

    const config = loadConfig({ DATABASE_URL: 'postgres://localhost/x', AUTH_JWT_SECRET: SECRET, AUTH_ISSUER: 'crove-auth', WEB_DIST: '/nonexistent' });
    const app = createHttpApp({ config, runtime, store, authenticate: async () => user, pool: {} as pg.Pool, aiEnabled: false });
    const headers = { authorization: 'Bearer t', [ORG_HEADER]: 'acme', 'content-type': 'application/json' };

    const starterRes = await app.request('/api/rpc/sign/template/installStarter', {
      method: 'POST',
      headers,
      body: JSON.stringify({ json: { kind: 'service_agreement' } }),
    });
    expect(starterRes.status).toBe(429);
    expect(store.putCalls).toEqual([]);
    expect(executed).toHaveLength(1);
    expect(executed[0]?.name).toBe('kernel.file.upload.admit');
    expect(executed[0]?.input).toMatchObject({ sizeBytes: expect.any(Number), sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });

    executed.length = 0;
    const vietqrRes = await app.request('/api/rpc/sign/depositProfile/upsert', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        json: {
          bankCode: 'vcb',
          accountNumber: '0123456789',
          accountHolder: 'CONG TY ACME',
          vietqrPngBase64: TINY_PNG_BASE64,
        },
      }),
    });
    expect(vietqrRes.status).toBe(429);
    expect(store.putCalls).toEqual([]);
    expect(executed).toEqual([
      {
        name: 'kernel.file.upload.admit',
        input: { sizeBytes: TINY_PNG_BYTES.byteLength, sha256: sha256Hex(TINY_PNG_BYTES) },
      },
    ]);
  });

  it('http.ts: POST /api/meetings/:id/live-chunk refuses UPLOAD_LIMIT_REACHED before sealing or storing a blob', async () => {
    const orgId = randomUUID();
    const meetingId = randomUUID();
    const user = makeUser();
    const store = makeMemoryStore();
    const executed: Array<{ name: string; input: unknown }> = [];
    const runtime = {
      installed: () => true,
      modules: () => ['kernel', 'meetings'],
      forUser: async () => [{ orgId, slug: 'acme', name: 'Acme', role: 'member' }],
      query: vi.fn(async (name: string) => {
        if (name === 'meetings.meeting.get') return { isRecorder: true, keepVideo: false, liveNotes: true };
        throw new Error(`unexpected query: ${name}`);
      }),
      execute: vi.fn(async (name: string, input: unknown) => {
        executed.push({ name, input });
        if (name === 'kernel.file.upload.admit') throw REFUSED;
        throw new Error(`unexpected command: ${name}`);
      }),
    } as unknown as Runtime;

    const broker = { id: 'test', keyId: 'k1', deriveKey: () => Buffer.alloc(32, 7) } as unknown as CredentialBroker;
    const config = loadConfig({ DATABASE_URL: 'postgres://localhost/x', AUTH_JWT_SECRET: SECRET, AUTH_ISSUER: 'crove-auth', WEB_DIST: '/nonexistent' });
    const app = createHttpApp({ config, runtime, store, broker, authenticate: async () => user, pool: {} as pg.Pool, aiEnabled: false });

    const res = await app.request(`/api/meetings/${meetingId}/live-chunk?seq=0&lengthSeconds=15`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer t',
        [ORG_HEADER]: 'acme',
        'content-type': 'audio/ogg',
        'content-length': String(SAMPLE_OGG.length),
      },
      body: SAMPLE_OGG,
    });
    expect(res.status).toBe(429);
    expect(await res.json()).toMatchObject({ code: 'UPLOAD_LIMIT_REACHED' });
    expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(store.putCalls).toEqual([]);
    expect(executed).toEqual([{ name: 'kernel.file.upload.admit', input: { sizeBytes: SAMPLE_OGG.length } }]);
  });

  it('http.ts: platform import (importId) on POST /api/meetings/:id/media is not counted against the member upload cap', async () => {
    const orgId = randomUUID();
    const meetingId = randomUUID();
    const importId = randomUUID();
    const stagingKey = `staging/${randomUUID()}`;
    const user = makeUser();
    const store = makeMemoryStore();
    store.blobs.set(stagingKey, new Uint8Array(SAMPLE_OGG));
    const executed: string[] = [];
    const runtime = {
      installed: () => true,
      modules: () => ['kernel', 'meetings'],
      forUser: async () => [{ orgId, slug: 'acme', name: 'Acme', role: 'member' }],
      query: vi.fn(async (name: string) => {
        if (name === 'meetings.meeting.get') return { isRecorder: true, keepVideo: false, liveNotes: false };
        if (name === 'kernel.meeting_platform.recordings') return [{ id: importId, hasAudio: true, hasVideo: false }];
        throw new Error(`unexpected query: ${name}`);
      }),
      execute: vi.fn(async (name: string) => {
        executed.push(name);
        if (name === 'kernel.file.upload.admit') throw REFUSED;
        if (name === 'kernel.meeting_platform.import.claim') return { stagingKey, meetingId };
        if (name === 'meetings.media.record') return { fileId: randomUUID() };
        throw new Error(`unexpected command: ${name}`);
      }),
    } as unknown as Runtime;

    const broker = { id: 'test', keyId: 'k1', deriveKey: () => Buffer.alloc(32, 7) } as unknown as CredentialBroker;
    const config = loadConfig({ DATABASE_URL: 'postgres://localhost/x', AUTH_JWT_SECRET: SECRET, AUTH_ISSUER: 'crove-auth', WEB_DIST: '/nonexistent' });
    const app = createHttpApp({
      config,
      runtime,
      store,
      broker,
      mediaMeasurer: { configured: true, measure: async () => 12, measureBytes: async () => 12 },
      authenticate: async () => user,
      pool: {} as pg.Pool,
      aiEnabled: false,
    });

    const res = await app.request(`/api/meetings/${meetingId}/media`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer t',
        [ORG_HEADER]: 'acme',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ importId, kind: 'audio' }),
    });
    expect(res.status).toBe(200);
    expect(executed).toEqual(['kernel.meeting_platform.import.claim', 'meetings.media.record']);
    expect(executed).not.toContain('kernel.file.upload.admit');
    expect(executed).not.toContain('kernel.meeting_platform.import.claim_failed');
  });

  for (const client of ['extension', 'desktop'] as const) {
    it(`http.ts: POST /api/meetings/:id/media with ${client} token counts against the org upload cap and refuses UPLOAD_LIMIT_REACHED (#7256)`, async () => {
      const orgId = randomUUID();
      const meetingId = randomUUID();
      const tokenId = randomUUID();
      const userId = randomUUID();
      const user = makeUser({
        userId,
        sessionId: '',
        extension: { tokenId, orgId, userId, scopes: ['meetings'], expiresAt: new Date(Date.now() + 86_400_000).toISOString(), client },
      });
      const store = makeMemoryStore();
      const executed: Array<{ name: string; input: unknown; actor: unknown }> = [];
      const runtime = {
        installed: () => true,
        modules: () => ['kernel', 'meetings'],
        query: vi.fn(async (name: string) => {
          if (name === 'meetings.meeting.extension_status') return { keepVideo: false, liveNotes: false };
          throw new Error(`unexpected query: ${name}`);
        }),
        execute: vi.fn(async (name: string, input: unknown, opts?: { actor?: unknown }) => {
          executed.push({ name, input, actor: opts?.actor });
          if (name === 'kernel.file.upload.admit') throw REFUSED;
          throw new Error(`unexpected command: ${name}`);
        }),
      } as unknown as Runtime;

      const broker = { id: 'test', keyId: 'k1', deriveKey: () => Buffer.alloc(32, 7) } as unknown as CredentialBroker;
      const config = loadConfig({ DATABASE_URL: 'postgres://localhost/x', AUTH_JWT_SECRET: SECRET, AUTH_ISSUER: 'crove-auth', WEB_DIST: '/nonexistent' });
      const app = createHttpApp({
        config,
        runtime,
        store,
        broker,
        mediaMeasurer: { configured: true, measure: async () => 12, measureBytes: async () => 12 },
        authenticate: async () => user,
        pool: {} as pg.Pool,
        aiEnabled: false,
      });

      const res = await app.request(`/api/meetings/${meetingId}/media?kind=audio`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer crx_test',
          'content-type': 'audio/ogg',
          'content-length': String(SAMPLE_OGG.length),
        },
        body: SAMPLE_OGG,
      });
      expect(res.status).toBe(429);
      expect(await res.json()).toMatchObject({ code: 'UPLOAD_LIMIT_REACHED' });
      expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(0);
      expect(store.putCalls).toEqual([]);
      expect(executed).toHaveLength(1);
      expect(executed[0]).toMatchObject({
        name: 'kernel.file.upload.admit',
        input: { sizeBytes: SAMPLE_OGG.length },
        actor: { type: 'user', userId: user.userId, extension: { tokenId, scopes: ['meetings'], client } },
      });
    });

    it(`http.ts: POST /api/meetings/:id/live-chunk with ${client} token counts against the org upload cap and refuses UPLOAD_LIMIT_REACHED (#7256)`, async () => {
      const orgId = randomUUID();
      const meetingId = randomUUID();
      const tokenId = randomUUID();
      const userId = randomUUID();
      const user = makeUser({
        userId,
        sessionId: '',
        extension: { tokenId, orgId, userId, scopes: ['meetings'], expiresAt: new Date(Date.now() + 86_400_000).toISOString(), client },
      });
      const store = makeMemoryStore();
      const executed: Array<{ name: string; input: unknown; actor: unknown }> = [];
      const runtime = {
        installed: () => true,
        modules: () => ['kernel', 'meetings'],
        query: vi.fn(async (name: string) => {
          if (name === 'meetings.meeting.extension_status') return { keepVideo: false, liveNotes: true };
          throw new Error(`unexpected query: ${name}`);
        }),
        execute: vi.fn(async (name: string, input: unknown, opts?: { actor?: unknown }) => {
          executed.push({ name, input, actor: opts?.actor });
          if (name === 'kernel.file.upload.admit') throw REFUSED;
          throw new Error(`unexpected command: ${name}`);
        }),
      } as unknown as Runtime;

      const broker = { id: 'test', keyId: 'k1', deriveKey: () => Buffer.alloc(32, 7) } as unknown as CredentialBroker;
      const config = loadConfig({ DATABASE_URL: 'postgres://localhost/x', AUTH_JWT_SECRET: SECRET, AUTH_ISSUER: 'crove-auth', WEB_DIST: '/nonexistent' });
      const app = createHttpApp({ config, runtime, store, broker, authenticate: async () => user, pool: {} as pg.Pool, aiEnabled: false });

      const res = await app.request(`/api/meetings/${meetingId}/live-chunk?seq=0&lengthSeconds=15`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer crx_test',
          'content-type': 'audio/ogg',
          'content-length': String(SAMPLE_OGG.length),
        },
        body: SAMPLE_OGG,
      });
      expect(res.status).toBe(429);
      expect(await res.json()).toMatchObject({ code: 'UPLOAD_LIMIT_REACHED' });
      expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(0);
      expect(store.putCalls).toEqual([]);
      expect(executed).toHaveLength(1);
      expect(executed[0]).toMatchObject({
        name: 'kernel.file.upload.admit',
        input: { sizeBytes: SAMPLE_OGG.length },
        actor: { type: 'user', userId: user.userId, extension: { tokenId, scopes: ['meetings'], client } },
      });
    });
  }

  it('forwards storageReservationId from admit to messenger.attachment.create and outbound_staging_insert (#13918)', async () => {
    const orgId = randomUUID();
    const channelId = randomUUID();
    const convId = randomUUID();
    const connId = randomUUID();
    const user = makeUser();
    const msgReservationId = randomUUID();
    const inboxReservationId = randomUUID();
    const store = makeMemoryStore();

    const msgExecuted: Array<{ name: string; input: Record<string, unknown> }> = [];
    const msgRuntime = {
      installed: () => true,
      query: vi.fn(async () => ({ channelId })),
      execute: vi.fn(async (name: string, input: Record<string, unknown>) => {
        msgExecuted.push({ name, input });
        if (name === 'messenger.attachment.create') {
          return { fileId: input.attachmentId, filename: input.filename, contentType: input.contentType, sizeBytes: input.sizeBytes };
        }
        throw new Error(`unexpected command: ${name}`);
      }),
    } as unknown as Runtime;

    const msgApp = new Hono<{ Variables: { user: AuthUser } }>();
    msgApp.use('*', async (c, next) => {
      c.set('user', user);
      await next();
    });
    mountMessengerAttachmentRoutes(msgApp, {
      runtime: msgRuntime,
      store,
      directUploads: new ConcurrencyLimiter({ total: 2 }),
      busy: () => new DomainError('BUSY', 503, 'busy'),
      readOrgHeader: () => orgId,
      resolveOrg: async () => orgId,
      assertUploadOrigin: () => {},
      admitUploadBytes: async () => ({ counted: true, storageReservationId: msgReservationId }),
      putFile: async (s, key, bytes, ct) => s.put(key, bytes, ct),
      readVerified: async () => {
        throw new Error('unused');
      },
      problem: (c, err) => c.json({ error: String(err) }, 500),
    });

    const pdfReq = makeMultipartRequest(
      `https://ludy.test/api/messenger/channels/${channelId}/attachments`,
      SAMPLE_PDF,
      'doc.pdf',
      'application/pdf',
    );
    const msgRes = await msgApp.request(pdfReq);
    expect(msgRes.status).toBe(201);
    expect(msgExecuted).toHaveLength(1);
    expect(msgExecuted[0]?.name).toBe('messenger.attachment.create');
    expect(msgExecuted[0]?.input.storageReservationId).toBe(msgReservationId);

    const inboxExecuted: Array<{ name: string; input: Record<string, unknown> }> = [];
    const inboxRuntime = {
      query: vi.fn(async () => ({
        conversationId: convId,
        channelConnectionId: connId,
        kind: 'direct',
        provider: 'facebook_page',
        pendingCount: 0,
      })),
      execute: vi.fn(async (name: string, input: Record<string, unknown>) => {
        inboxExecuted.push({ name, input });
        if (name === 'kernel.file.upload.admit') return { counted: true, storageReservationId: inboxReservationId };
        if (name === 'kernel.conversation.outbound_staging_insert') return { id: randomUUID() };
        throw new Error(`unexpected command: ${name}`);
      }),
    } as unknown as Runtime;

    const staged = await handleConversationOutboundAttachmentUpload({
      runtime: inboxRuntime,
      store,
      user,
      orgId,
      conversationId: convId,
      req: makeMultipartRequest('https://ludy.test/api/inbox/attachments', TINY_PNG_BYTES, 'photo.png', 'image/png'),
    });
    expect(staged.sizeBytes).toBe(TINY_PNG_BYTES.byteLength);
    expect(inboxExecuted.map((e) => e.name)).toEqual([
      'kernel.file.upload.admit',
      'kernel.conversation.outbound_staging_insert',
    ]);
    expect(inboxExecuted[1]?.input.storageReservationId).toBe(inboxReservationId);
  });

  it('forwards storageReservationId from admit to note-attachments and all 7 project-attachments commit commands (#13918)', async () => {
    const orgId = randomUUID();
    const projectId = randomUUID();
    const user = makeUser();
    const store = makeMemoryStore();

    const makeCapturingRuntime = (reservationId: string, queryResult: unknown = undefined) => {
      const executed: Array<{ name: string; input: Record<string, unknown> }> = [];
      const runtime = {
        query: vi.fn(async () => queryResult),
        execute: vi.fn(async (name: string, input: Record<string, unknown>) => {
          executed.push({ name, input });
          if (name === 'kernel.file.upload.admit') return { counted: true, storageReservationId: reservationId };
          if (name === 'notes.attachment.create') {
            return {
              attachmentId: input.attachmentId,
              noteId: input.noteId,
              extractStatus: input.extractStatus,
              createdAt: new Date().toISOString(),
            };
          }
          return { attachment: { id: input.attachmentId }, photo: { id: input.photoId }, revision: { id: input.revisionId } };
        }),
      } as unknown as Runtime;
      return { runtime, executed };
    };

    const noteResId = randomUUID();
    const noteCap = makeCapturingRuntime(noteResId);
    await handleNoteAttachmentUpload({
      runtime: noteCap.runtime,
      store,
      user,
      orgId,
      noteId: randomUUID(),
      req: makeMultipartRequest('https://ludy.test/api/notes/attachments', SAMPLE_PDF, 'note.pdf', 'application/pdf'),
    });
    expect(noteCap.executed.map((e) => e.name)).toEqual(['kernel.file.upload.admit', 'notes.attachment.create']);
    expect(noteCap.executed[1]?.input.storageReservationId).toBe(noteResId);

    const taskResId = randomUUID();
    const taskCap = makeCapturingRuntime(taskResId);
    await handleProjectTaskAttachmentUpload({
      runtime: taskCap.runtime,
      store,
      user,
      orgId,
      projectId,
      projectTaskId: randomUUID(),
      req: makeMultipartRequest('https://ludy.test/api/projects/attachments', SAMPLE_PDF, 'task.pdf', 'application/pdf'),
    });
    expect(taskCap.executed.map((e) => e.name)).toEqual(['kernel.file.upload.admit', 'projects.task.attachment.create']);
    expect(taskCap.executed[1]?.input.storageReservationId).toBe(taskResId);

    const commsResId = randomUUID();
    const commsCap = makeCapturingRuntime(commsResId);
    await handleProjectCommsAttachmentUpload({
      runtime: commsCap.runtime,
      store,
      user,
      orgId,
      projectId,
      threadId: randomUUID(),
      messageId: randomUUID(),
      req: makeMultipartRequest('https://ludy.test/api/projects/comms/attachments', SAMPLE_PDF, 'comms.pdf', 'application/pdf'),
    });
    expect(commsCap.executed.map((e) => e.name)).toEqual(['kernel.file.upload.admit', 'projects.comms.attachment.create']);
    expect(commsCap.executed[1]?.input.storageReservationId).toBe(commsResId);

    const proofResId = randomUUID();
    const proofCap = makeCapturingRuntime(proofResId, { canManage: true, proof: { status: 'in_review' } });
    await handleProjectProofRevisionUpload({
      runtime: proofCap.runtime,
      store,
      user,
      orgId,
      projectId,
      proofId: randomUUID(),
      req: makeMultipartRequest('https://ludy.test/api/projects/proofs/revisions', TINY_PNG_BYTES, 'proof.png', 'image/png'),
    });
    expect(proofCap.executed.map((e) => e.name)).toEqual(['kernel.file.upload.admit', 'projects.proof.revision_add']);
    expect(proofCap.executed[1]?.input.storageReservationId).toBe(proofResId);

    const siteLogResId = randomUUID();
    const siteLogCap = makeCapturingRuntime(siteLogResId, {
      canEdit: true,
      canManage: true,
      siteLog: { status: 'draft', portalVisible: false, photos: [] },
    });
    await handleProjectSiteLogPhotoUpload({
      runtime: siteLogCap.runtime,
      store,
      user,
      orgId,
      projectId,
      siteLogId: randomUUID(),
      req: makeMultipartRequest('https://ludy.test/api/projects/site-logs/photos', TINY_PNG_BYTES, 'site.png', 'image/png'),
    });
    expect(siteLogCap.executed.map((e) => e.name)).toEqual(['kernel.file.upload.admit', 'projects.site_log.photo_attach']);
    expect(siteLogCap.executed[1]?.input.storageReservationId).toBe(siteLogResId);

    const punchResId = randomUUID();
    const punchCap = makeCapturingRuntime(punchResId, { canEdit: true, item: { status: 'open' }, photos: [] });
    await handleProjectPunchItemPhotoUpload({
      runtime: punchCap.runtime,
      store,
      user,
      orgId,
      projectId,
      punchItemId: randomUUID(),
      req: makeMultipartRequest('https://ludy.test/api/projects/punch/photos', TINY_PNG_BYTES, 'punch.png', 'image/png'),
    });
    expect(punchCap.executed.map((e) => e.name)).toEqual(['kernel.file.upload.admit', 'projects.punch_item.photo_attach']);
    expect(punchCap.executed[1]?.input.storageReservationId).toBe(punchResId);

    const equipResId = randomUUID();
    const equipCap = makeCapturingRuntime(equipResId, {
      canManage: true,
      checkout: { status: 'checked_out' },
      photos: [],
    });
    await handleProjectEquipmentPhotoUpload({
      runtime: equipCap.runtime,
      store,
      user,
      orgId,
      projectId,
      checkoutId: randomUUID(),
      req: makeMultipartRequest('https://ludy.test/api/projects/equipment/photos', TINY_PNG_BYTES, 'equip.png', 'image/png'),
    });
    expect(equipCap.executed.map((e) => e.name)).toEqual(['kernel.file.upload.admit', 'projects.equipment_photo.attach']);
    expect(equipCap.executed[1]?.input.storageReservationId).toBe(equipResId);

    const drawingResId = randomUUID();
    const drawingCap = makeCapturingRuntime(drawingResId, {
      canManage: true,
      drawing: { status: 'active' },
      revisions: [],
    });
    const drawingForm = new FormData();
    drawingForm.append('file', new File([new Uint8Array(TINY_PNG_BYTES)], 'plan.png', { type: 'image/png' }));
    drawingForm.append('revisionCode', 'REV-1');
    await handleProjectDrawingRevisionUpload({
      runtime: drawingCap.runtime,
      store,
      user,
      orgId,
      projectId,
      drawingId: randomUUID(),
      req: new Request('https://ludy.test/api/projects/drawings/revisions', { method: 'POST', body: drawingForm }),
    });
    expect(drawingCap.executed.map((e) => e.name)).toEqual(['kernel.file.upload.admit', 'projects.drawing_revision.create']);
    expect(drawingCap.executed[1]?.input.storageReservationId).toBe(drawingResId);
  });

  it('releases storageReservationId on drawing upload post-admit failures and replay race without masking errors (#14406)', async () => {
    const orgId = randomUUID();
    const projectId = randomUUID();
    const drawingId = randomUUID();
    const user = makeUser();
    const makeDrawingReq = (revisionCode: string, clientUploadToken?: string) => {
      const form = new FormData();
      form.append('file', new File([new Uint8Array(SAMPLE_PDF)], 'plan.pdf', { type: 'application/pdf' }));
      form.append('revisionCode', revisionCode);
      if (clientUploadToken) form.append('clientUploadToken', clientUploadToken);
      return new Request('https://ludy.test/api/projects/drawings/revisions', { method: 'POST', body: form });
    };
    const drawingPrecheck = { canManage: true, drawing: { status: 'active' }, revisions: [] };

    // 1. Blob store put failure releases reservation with reason blob_put_failed and rethrows original error.
    const putErr = new Error('blob write boom');
    const putFailResId = randomUUID();
    const putFailExec: Array<{ name: string; input: Record<string, unknown>; orgId: string }> = [];
    const putFailStore = makeMemoryStore();
    putFailStore.put = async () => {
      throw putErr;
    };
    const putFailRuntime = {
      query: vi.fn(async () => drawingPrecheck),
      execute: vi.fn(async (name: string, input: Record<string, unknown>, opts: { orgId: string }) => {
        putFailExec.push({ name, input, orgId: opts.orgId });
        if (name === 'kernel.file.upload.admit') return { counted: true, storageReservationId: putFailResId };
        if (name === 'kernel.file.upload.release_failed_reservation') return { released: true };
        throw new Error(`unexpected command: ${name}`);
      }),
    } as unknown as Runtime;
    await expect(
      handleProjectDrawingRevisionUpload({
        runtime: putFailRuntime,
        store: putFailStore,
        user,
        orgId,
        projectId,
        drawingId,
        req: makeDrawingReq('REV-PUT-FAIL'),
      }),
    ).rejects.toBe(putErr);
    expect(putFailExec).toEqual([
      { name: 'kernel.file.upload.admit', input: { sizeBytes: SAMPLE_PDF.byteLength }, orgId },
      {
        name: 'kernel.file.upload.release_failed_reservation',
        input: { reservationId: putFailResId, sizeBytes: SAMPLE_PDF.byteLength, releaseCause: 'blob_put_failed' },
        orgId,
      },
    ]);

    // 2. Commit failure deletes blob, releases reservation with reason commit_failed, and does not mask error even if release throws.
    const commitErr = new DomainError('INTERNAL', 500, 'commit boom');
    const commitFailResId = randomUUID();
    const commitFailExec: Array<{ name: string; input: Record<string, unknown>; orgId: string }> = [];
    const commitFailStore = makeMemoryStore();
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const commitFailRuntime = {
        query: vi.fn(async () => drawingPrecheck),
        execute: vi.fn(async (name: string, input: Record<string, unknown>, opts: { orgId: string }) => {
          commitFailExec.push({ name, input, orgId: opts.orgId });
          if (name === 'kernel.file.upload.admit') return { counted: true, storageReservationId: commitFailResId };
          if (name === 'projects.drawing_revision.create') throw commitErr;
          if (name === 'kernel.file.upload.release_failed_reservation') throw new Error('release boom');
          throw new Error(`unexpected command: ${name}`);
        }),
      } as unknown as Runtime;
      await expect(
        handleProjectDrawingRevisionUpload({
          runtime: commitFailRuntime,
          store: commitFailStore,
          user,
          orgId,
          projectId,
          drawingId,
          req: makeDrawingReq('REV-COMMIT-FAIL'),
        }),
      ).rejects.toBe(commitErr);
    } finally {
      errorSpy.mockRestore();
    }
    expect(commitFailStore.blobs.size).toBe(0);
    expect(commitFailExec.map((e) => e.name)).toEqual([
      'kernel.file.upload.admit',
      'projects.drawing_revision.create',
      'kernel.file.upload.release_failed_reservation',
    ]);
    expect(commitFailExec[2]).toEqual({
      name: 'kernel.file.upload.release_failed_reservation',
      input: { reservationId: commitFailResId, sizeBytes: SAMPLE_PDF.byteLength, releaseCause: 'commit_failed' },
      orgId,
    });

    // 3. Concurrent clientUploadToken replay race deletes losing blob and releases reservation with reason replay_race.
    const raceToken = randomUUID();
    const raceResId = randomUUID();
    const raceExec: Array<{ name: string; input: Record<string, unknown>; orgId: string }> = [];
    const raceStore = makeMemoryStore();
    const winningResult = {
      drawing: { id: drawingId },
      revision: { id: randomUUID(), revisionCode: 'REV-RACE' },
    };
    let lookupCalls = 0;
    const raceRuntime = {
      query: vi.fn(async (name: string) => {
        if (name === 'projects.drawing.get') return drawingPrecheck;
        if (name === 'projects.drawing_revision.find_by_upload_token') {
          lookupCalls += 1;
          return lookupCalls === 1 ? { status: 'not_found' } : { status: 'found', result: winningResult };
        }
        throw new Error(`unexpected query: ${name}`);
      }),
      execute: vi.fn(async (name: string, input: Record<string, unknown>, opts: { orgId: string }) => {
        raceExec.push({ name, input, orgId: opts.orgId });
        if (name === 'kernel.file.upload.admit') return { counted: true, storageReservationId: raceResId };
        if (name === 'projects.drawing_revision.create') {
          throw new DomainError('PROJECT_DRAWING_REVISION_UPLOAD_TOKEN_TAKEN', 409, 'taken');
        }
        if (name === 'kernel.file.upload.release_failed_reservation') return { released: true };
        throw new Error(`unexpected command: ${name}`);
      }),
    } as unknown as Runtime;
    const raceOutcome = await handleProjectDrawingRevisionUpload({
      runtime: raceRuntime,
      store: raceStore,
      user,
      orgId,
      projectId,
      drawingId,
      req: makeDrawingReq('REV-RACE', raceToken),
    });
    expect(raceOutcome).toEqual({ result: winningResult, replayed: true });
    expect(raceStore.blobs.size).toBe(0);
    expect(raceExec.map((e) => e.name)).toEqual([
      'kernel.file.upload.admit',
      'projects.drawing_revision.create',
      'kernel.file.upload.release_failed_reservation',
    ]);
    expect(raceExec[2]).toEqual({
      name: 'kernel.file.upload.release_failed_reservation',
      input: { reservationId: raceResId, sizeBytes: SAMPLE_PDF.byteLength, releaseCause: 'replay_race' },
      orgId,
    });

    // 4. Lookup error inside replay race catch still releases reservation before propagating the lookup error.
    const foreignToken = randomUUID();
    const foreignResId = randomUUID();
    const foreignExec: Array<{ name: string; input: Record<string, unknown> }> = [];
    const foreignStore = makeMemoryStore();
    let foreignLookupCalls = 0;
    const foreignRuntime = {
      query: vi.fn(async (name: string) => {
        if (name === 'projects.drawing.get') return drawingPrecheck;
        if (name === 'projects.drawing_revision.find_by_upload_token') {
          foreignLookupCalls += 1;
          return foreignLookupCalls === 1 ? { status: 'not_found' } : { status: 'foreign_owner' };
        }
        throw new Error(`unexpected query: ${name}`);
      }),
      execute: vi.fn(async (name: string, input: Record<string, unknown>) => {
        foreignExec.push({ name, input });
        if (name === 'kernel.file.upload.admit') return { counted: true, storageReservationId: foreignResId };
        if (name === 'projects.drawing_revision.create') {
          throw new DomainError('PROJECT_DRAWING_REVISION_UPLOAD_TOKEN_TAKEN', 409, 'taken');
        }
        if (name === 'kernel.file.upload.release_failed_reservation') return { released: true };
        throw new Error(`unexpected command: ${name}`);
      }),
    } as unknown as Runtime;
    await expect(
      handleProjectDrawingRevisionUpload({
        runtime: foreignRuntime,
        store: foreignStore,
        user,
        orgId,
        projectId,
        drawingId,
        req: makeDrawingReq('REV-FOREIGN', foreignToken),
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_DRAWING_REVISION_UPLOAD_TOKEN_TAKEN', status: 409 });
    expect(foreignStore.blobs.size).toBe(0);
    expect(foreignExec[2]).toEqual({
      name: 'kernel.file.upload.release_failed_reservation',
      input: { reservationId: foreignResId, sizeBytes: SAMPLE_PDF.byteLength, releaseCause: 'commit_failed' },
    });

    // 5. Self-host admit (no storageReservationId) never calls release_failed_reservation.
    const selfHostExec: Array<{ name: string }> = [];
    const selfHostStore = makeMemoryStore();
    const selfHostRuntime = {
      query: vi.fn(async () => drawingPrecheck),
      execute: vi.fn(async (name: string) => {
        selfHostExec.push({ name });
        if (name === 'kernel.file.upload.admit') return { counted: true };
        throw commitErr;
      }),
    } as unknown as Runtime;
    await expect(
      handleProjectDrawingRevisionUpload({
        runtime: selfHostRuntime,
        store: selfHostStore,
        user,
        orgId,
        projectId,
        drawingId,
        req: makeDrawingReq('REV-SELFHOST'),
      }),
    ).rejects.toBe(commitErr);
    expect(selfHostExec.map((e) => e.name)).toEqual([
      'kernel.file.upload.admit',
      'projects.drawing_revision.create',
    ]);
  });
});
