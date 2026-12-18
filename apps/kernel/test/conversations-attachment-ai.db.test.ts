// SPDX-License-Identifier: AGPL-3.0-only
// Dy voice-note transcript and PDF/Office file summary on PostgreSQL 17 (#9833 Slice 2):
// auto-enqueue toggle (admin-only), on-demand request (R2/external outbox), metered transcription and
// sandbox extraction + summary, AI-off reset/fail paths, stale requested sweep, DB immutability guard,
// and PDPL find/erase/erased-party refusal.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ConversationWriter, metered, type AiMeter } from '@ludy/agent';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import type { ExtractClient } from '@ludy/extract-contract';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { ConversationDetail, ConversationEvent } from '@ludy/kernel-contract';
import { Runtime, sha256Hex, type BlobStore } from '@ludy/kernel-runtime';
import {
  failAttachmentAiUnconfigured,
  resetAttachmentAiUnconfigured,
  runConversationAttachment,
  runConversationAttachmentAi,
  sweepConversationDrafts,
} from '../src/conversations-worker.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const SYSTEM = { type: 'system' as const, component: 'conversations' };
const ISSUER = 'https://issuer.test';

const OGG_BYTES = Buffer.concat([Buffer.from('OggS\x00\x02', 'ascii'), Buffer.alloc(64, 0x11)]);
const PDF_BYTES = Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF\n', 'ascii');
const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const PPTX_MIME = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';

// Minimal valid OOXML ZIP local headers ([Content_Types].xml + entry path) recognised by sniffConversationAttachment.
function zipEntry(entryName: string): Buffer {
  const name = Buffer.from(entryName, 'utf8');
  const header = Buffer.alloc(30 + name.length);
  header.writeUInt32LE(0x04034b50, 0);
  header.writeUInt16LE(20, 4);
  header.writeUInt16LE(name.length, 26);
  name.copy(header, 30);
  return header;
}
const ooxmlZip = (entryName: string): Buffer => Buffer.concat([zipEntry('[Content_Types].xml'), zipEntry(entryName)]);

const DOCX_BYTES = ooxmlZip('word/document.xml');
const XLSX_BYTES = ooxmlZip('xl/workbook.xml');
const PPTX_BYTES = ooxmlZip('ppt/presentation.xml');

class MemoryStore implements BlobStore {
  readonly blobs = new Map<string, Uint8Array>();
  async put(key: string, bytes: Uint8Array) {
    this.blobs.set(key, bytes);
    return `content:${sha256Hex(bytes)}`;
  }
  async get(key: string) {
    const b = this.blobs.get(key);
    if (!b) throw new Error('missing blob');
    return b;
  }
  async delete(key: string) {
    this.blobs.delete(key);
  }
}

suite('Dy voice-note transcript and file summary on PostgreSQL (#9833 Slice 2)', () => {
  const dbName = `ludy_test_conv_att_ai_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let workerDb: Db;
  let rt: Runtime;
  let worker: Runtime;
  const store = new MemoryStore();
  let media: Server;
  let mediaBase = '';
  const answers = new Map<string, { type: string; body: Buffer }>();
  const egress = { allowed: () => true, anyPort: true, httpsOnly: false };

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const, sessionId: randomUUID() });
  const asMfa = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal2' as const, sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }
  const rows = <T extends pg.QueryResultRow>(text: string, params: unknown[] = []) => admin(async (c) => (await c.query<T>(text, params)).rows);

  type Org = { orgId: string; owner: string; admin: string; member: string; viewer: string; connectionId: string };
  const person = async (name: string) =>
    (await upsertIdentity(db, {
      issuer: ISSUER,
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@att-ai.test`,
      name: null,
    })) as string;

  async function org(): Promise<Org> {
    const owner = await person('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${randomUUID().slice(0, 6)}`);
    const adm = await person('admin');
    const member = await person('member');
    const viewer = await person('viewer');
    await rows(
      "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')",
      [orgId, adm, member, viewer],
    );
    // Direct threads require kernel.conversation.direct.read (and direct.write for writes), both seeded on desk.agent (#2306, #2331).
    await rows(
      "INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, granted_by) VALUES ($1, $2, 'desk.agent', $4), ($1, $3, 'desk.agent', $4)",
      [orgId, member, viewer, owner],
    );
    const connectionId = randomUUID();
    await rows(
      "INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by) VALUES ($1, $2, 'zalo_oa', $3, 'Kênh thử', $4)",
      [orgId, connectionId, `acct-${randomUUID().slice(0, 8)}`, owner],
    );
    return { orgId, owner, admin: adm, member, viewer, connectionId };
  }

  let tick = 0;
  async function storeAttachment(
    o: Org,
    opts: {
      threadId: string;
      kind: 'audio' | 'file' | 'image';
      path: string;
      type: string;
      body: Buffer;
      fileName: string;
      durationSeconds?: number;
      attachmentAiEnabled?: boolean;
    },
  ): Promise<{ attachmentId: string; conversationId: string; storageKey: string }> {
    answers.set(opts.path, { type: opts.type, body: opts.body });
    const event: ConversationEvent = {
      kind: 'direct',
      threadId: opts.threadId,
      messageId: `m-${opts.threadId}-${tick++}`,
      direction: 'in',
      contact: { id: `u-${opts.threadId}`, name: `Khách ${opts.threadId}` },
      text: opts.kind === 'audio' ? '[Khách gửi tin nhắn thoại]' : opts.kind === 'file' ? '[Khách gửi tệp]' : '[Khách gửi ảnh]',
      at: new Date(Date.now() - 60_000 + tick).toISOString(),
      attachments: [
        {
          kind: opts.kind,
          url: `https://cdn.zdn.vn${opts.path}`,
          fileName: opts.fileName,
          ...(opts.durationSeconds !== undefined ? { durationSeconds: opts.durationSeconds } : {}),
        },
      ],
    };
    await worker.execute('kernel.conversation.ingest', { connectionId: o.connectionId, events: [event] }, { actor: SYSTEM, orgId: o.orgId });
    const [att] = await rows<{ id: string; storage_key: string }>(
      'SELECT id, storage_key FROM ludy_kernel.conversation_attachment WHERE org_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1',
      [o.orgId],
    );
    const [conv] = await rows<{ id: string }>(
      'SELECT id FROM ludy_kernel.conversation WHERE org_id = $1 AND external_thread_id = $2',
      [o.orgId, opts.threadId],
    );
    await rows('UPDATE ludy_kernel.conversation_attachment SET source_url = $1 WHERE org_id = $2 AND id = $3', [`${mediaBase}${opts.path}`, o.orgId, att!.id]);
    const status = await runConversationAttachment(
      { runtime: worker, store, hosts: ['127.0.0.1'], egress, attachmentAiEnabled: opts.attachmentAiEnabled ?? false },
      { orgId: o.orgId, connectionId: o.connectionId, action: 'attachment', attachmentId: att!.id },
    );
    expect(status).toBe('stored');
    return { attachmentId: att!.id, conversationId: conv!.id, storageKey: att!.storage_key };
  }

  beforeAll(async () => {
    media = createServer((req, res) => {
      const answer = req.url ? answers.get(req.url) : undefined;
      if (!answer) {
        res.statusCode = 404;
        res.end();
        return;
      }
      res.statusCode = 200;
      res.setHeader('content-type', answer.type);
      res.end(answer.body);
    });
    await new Promise<void>((resolve) => media.listen(0, '127.0.0.1', resolve));
    const addr = media.address() as AddressInfo;
    mediaBase = `http://127.0.0.1:${addr.port}`;

    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();

    const parsed = new URL(ADMIN as string);
    parsed.pathname = `/${dbName}`;
    adminUrl = parsed.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    const appPassword = `app_${randomUUID().replaceAll('-', '')}`;
    const workerPassword = `wrk_${randomUUID().replaceAll('-', '')}`;
    await setRolePasswords(adminUrl, { ludy_app: appPassword, ludy_worker: workerPassword });

    const login = (user: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = user;
      u.password = password;
      return u.toString();
    };

    pool = createPool({ connectionString: login('ludy_app', appPassword), max: 4 });
    workerPool = createPool({ connectionString: login('ludy_worker', workerPassword), max: 2 });
    db = createDb(pool);
    workerDb = createDb(workerPool);

    const registered = { commands: [...kernelCommands], queries: [...kernelQueries({ inboundDomain: null })] };
    rt = new Runtime(db, { manifests: TEST_MANIFESTS, sessions: createSessionStatusSource('off'), stepUp: 'required' }).register(registered);
    worker = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register(registered);
  }, 60_000);

  afterAll(async () => {
    await new Promise<void>((resolve) => media?.close(() => resolve()));
    await pool?.end();
    await workerPool?.end();
    if (ADMIN) {
      const root = new pg.Client({ connectionString: ADMIN });
      await root.connect();
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await root.end();
    }
  });

  it('defaults auto_attachment_ai to true, enforces admin-only toggle, and auto-enqueues audio/file only when enabled', async () => {
    const o = await org();
    const initial = await rt.query<{ autoAttachmentAi: boolean }>('kernel.conversation.auto_attachment_ai', {}, { actor: asUser(o.viewer), orgId: o.orgId });
    expect(initial.autoAttachmentAi).toBe(true);

    // Members and viewers cannot toggle auto_attachment_ai.
    await expect(rt.execute('kernel.conversation.auto_attachment_ai_set', { autoAttachmentAi: false }, { actor: asUser(o.member), orgId: o.orgId })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(rt.execute('kernel.conversation.auto_attachment_ai_set', { autoAttachmentAi: false }, { actor: asUser(o.viewer), orgId: o.orgId })).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // With auto_attachment_ai = true and attachmentAiEnabled = true, storing an audio attachment auto-enqueues an outbox event.
    const autoAtt = await storeAttachment(o, {
      threadId: 'auto-on',
      kind: 'audio',
      path: '/auto-on.ogg',
      type: 'audio/ogg',
      body: OGG_BYTES,
      fileName: 'thoai-tu-dong.ogg',
      durationSeconds: 12,
      attachmentAiEnabled: true,
    });
    const [attRow] = await rows<{ ai_state: string }>('SELECT ai_state FROM ludy_kernel.conversation_attachment WHERE org_id = $1 AND id = $2', [o.orgId, autoAtt.attachmentId]);
    expect(attRow?.ai_state).toBe('requested');
    const outboxEvents = await rows<{ type: string; payload: Record<string, unknown> }>(
      "SELECT type, payload FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = 'kernel.conversation.attachment_ai_queued'",
      [o.orgId],
    );
    expect(outboxEvents).toHaveLength(1);
    expect(outboxEvents[0]?.payload).toMatchObject({ attachmentId: autoAtt.attachmentId, source: 'auto' });

    // Admin disables auto_attachment_ai -> storing a new file does NOT auto-enqueue.
    await rt.execute('kernel.conversation.auto_attachment_ai_set', { autoAttachmentAi: false }, { actor: asUser(o.admin), orgId: o.orgId });
    expect((await rt.query<{ autoAttachmentAi: boolean }>('kernel.conversation.auto_attachment_ai', {}, { actor: asUser(o.viewer), orgId: o.orgId })).autoAttachmentAi).toBe(false);

    const offAtt = await storeAttachment(o, {
      threadId: 'auto-off',
      kind: 'file',
      path: '/auto-off.pdf',
      type: 'application/pdf',
      body: PDF_BYTES,
      fileName: 'bao-gia.pdf',
      attachmentAiEnabled: true,
    });
    const [offRow] = await rows<{ ai_state: string }>('SELECT ai_state FROM ludy_kernel.conversation_attachment WHERE org_id = $1 AND id = $2', [o.orgId, offAtt.attachmentId]);
    expect(offRow?.ai_state).toBe('none');
  });

  it('transcribes voice notes and summarizes PDF, DOCX, XLSX and PPTX through the AI budget meter with tainted output', async () => {
    const o = await org();
    const other = await org();
    const meteredCalls: Array<{ feature: string; audioSeconds?: number; totalTokens?: number }> = [];
    const meter: AiMeter = {
      admit: async (call) => {
        meteredCalls.push({ feature: call.feature });
      },
      record: async (call, usage) => {
        const last = meteredCalls.at(-1);
        if (last && last.feature === call.feature) {
          if (usage.audioSeconds !== undefined) last.audioSeconds = usage.audioSeconds;
          if (usage.inputTokens !== undefined && usage.outputTokens !== undefined) {
            last.totalTokens = usage.inputTokens + usage.outputTokens;
          }
        }
      },
    };

    const audio = await storeAttachment(o, {
      threadId: 'voice-1',
      kind: 'audio',
      path: '/voice-1.ogg',
      type: 'audio/ogg',
      body: OGG_BYTES,
      fileName: 'khach-hoi-gia.ogg',
      durationSeconds: 19,
    });

    // Cross-org request is refused with 404 ATTACHMENT_NOT_FOUND.
    await expect(
      rt.execute('kernel.conversation.attachment_ai_request', { attachmentId: audio.attachmentId }, { actor: asUser(other.owner), orgId: other.orgId }),
    ).rejects.toMatchObject({ code: 'ATTACHMENT_NOT_FOUND' });

    // Image attachments are refused with 422 ATTACHMENT_AI_UNSUPPORTED.
    const png = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.from([0, 0, 0, 13]),
      Buffer.from('IHDR', 'ascii'),
      Buffer.from([0, 0, 0, 2, 0, 0, 0, 3]),
      Buffer.alloc(17),
    ]);
    const img = await storeAttachment(o, { threadId: 'img-1', kind: 'image', path: '/img-1.png', type: 'image/png', body: png, fileName: 'anh.png' });
    await expect(
      rt.execute('kernel.conversation.attachment_ai_request', { attachmentId: img.attachmentId }, { actor: asUser(o.member), orgId: o.orgId }),
    ).rejects.toMatchObject({ code: 'ATTACHMENT_AI_UNSUPPORTED' });

    // Member requests transcription on audio (no direct write on conversation_attachment; emits outbox event).
    const reqRes = await rt.execute<{ attachmentId: string; queued: boolean }>(
      'kernel.conversation.attachment_ai_request',
      { attachmentId: audio.attachmentId },
      { actor: asUser(o.member), orgId: o.orgId },
    );
    expect(reqRes).toEqual({ attachmentId: audio.attachmentId, queued: true });

    const fakeFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ text: 'Chào shop, em cần báo giá 10 thùng cà phê giao thứ Sáu.' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });

    const extractCalls: string[] = [];
    const fakeExtract: ExtractClient = {
      extract: (async (kind: string) => {
        extractCalls.push(kind);
        if (kind === 'pptx_pages_text') {
          return {
            ok: true,
            kind: 'pptx_pages_text',
            totalPages: 2,
            pages: [
              { page: 1, text: 'Bảng giá quý 4 cho 50 gói sản phẩm.', notes: 'Giao trước ngày 20.', hidden: false },
              { page: 2, text: 'Slide ẩn không đọc.', notes: '', hidden: true },
            ],
          };
        }
        return { ok: true, kind, text: `Nội dung trích xuất từ ${kind}: Khách yêu cầu báo giá 20 bộ thiết bị.` };
      }) as ExtractClient['extract'],
    };

    const writer = new ConversationWriter(
      { baseURL: 'http://localhost:1/v1', apiKey: null, model: 'test-model' },
      undefined,
      async ({ prompt }) =>
        metered('conversation.attachment_summary', async () => ({
          output: {
            summary: `Khách gửi tệp ${prompt.includes('Bảng giá quý 4') ? 'trình chiếu' : 'tài liệu'} hỏi báo giá và thời gian giao hàng.`,
          },
          usage: { inputTokens: 120, outputTokens: 35 },
        })),
    );

    const audioOutcome = await runConversationAttachmentAi(
      {
        runtime: worker,
        store,
        extract: fakeExtract,
        writer,
        transcribe: { provider: { baseURL: 'https://ai.example/v1', apiKey: 'test', model: 'whisper-1', fetch: fakeFetch } },
        meter,
      },
      { orgId: o.orgId, conversationId: audio.conversationId, attachmentId: audio.attachmentId, mediaKind: 'audio', action: 'attachment_ai' },
    );
    expect(audioOutcome).toBe('ready');

    const audioDetail = await rt.query<ConversationDetail>('kernel.conversation.get', { conversationId: audio.conversationId }, { actor: asUser(o.member), orgId: o.orgId });
    expect(audioDetail.messages[0]?.attachments[0]).toMatchObject({
      id: audio.attachmentId,
      mediaKind: 'audio',
      aiState: 'ready',
      aiTainted: true,
      aiErrorCode: null,
      aiNote: 'Chào shop, em cần báo giá 10 thùng cà phê giao thứ Sáu.',
    });

    // DB immutability trigger still forbids mutating stored blob metadata or clearing ai_tainted when ai_note is set.
    await expect(
      rows("UPDATE ludy_kernel.conversation_attachment SET file_name = 'tampered.ogg' WHERE org_id = $1 AND id = $2", [o.orgId, audio.attachmentId]),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      rows('UPDATE ludy_kernel.conversation_attachment SET ai_tainted = false WHERE org_id = $1 AND id = $2', [o.orgId, audio.attachmentId]),
    ).rejects.toThrow();

    // Summarize PDF, DOCX, XLSX and PPTX through the sandbox extractors.
    const fileCases = [
      { id: 'pdf', mime: 'application/pdf', bytes: PDF_BYTES, name: 'bao-gia.pdf' },
      { id: 'docx', mime: DOCX_MIME, bytes: DOCX_BYTES, name: 'hop-dong.docx' },
      { id: 'xlsx', mime: XLSX_MIME, bytes: XLSX_BYTES, name: 'bang-gia.xlsx' },
      { id: 'pptx', mime: PPTX_MIME, bytes: PPTX_BYTES, name: 'gioi-thieu.pptx' },
    ] as const;

    for (const fc of fileCases) {
      const att = await storeAttachment(o, {
        threadId: `file-${fc.id}`,
        kind: 'file',
        path: `/file-${fc.id}`,
        type: fc.mime,
        body: fc.bytes,
        fileName: fc.name,
      });
      const out = await runConversationAttachmentAi(
        { runtime: worker, store, extract: fakeExtract, writer, meter },
        { orgId: o.orgId, conversationId: att.conversationId, attachmentId: att.attachmentId, mediaKind: 'file', action: 'attachment_ai' },
      );
      expect(out, fc.id).toBe('ready');
      const detail = await rt.query<ConversationDetail>('kernel.conversation.get', { conversationId: att.conversationId }, { actor: asUser(o.owner), orgId: o.orgId });
      expect(detail.messages[0]?.attachments[0]).toMatchObject({
        id: att.attachmentId,
        aiState: 'ready',
        aiTainted: true,
        aiErrorCode: null,
      });
      expect(detail.messages[0]?.attachments[0]?.aiNote).toBeTruthy();
    }

    expect(extractCalls).toEqual(['pdf_text', 'docx_text', 'xlsx_text', 'pptx_pages_text']);
    expect(meteredCalls.filter((c) => c.feature === 'conversation.attachment_transcribe')).toEqual([
      { feature: 'conversation.attachment_transcribe', audioSeconds: 19, totalTokens: 0 },
    ]);
    expect(meteredCalls.filter((c) => c.feature === 'conversation.attachment_summary')).toHaveLength(4);
  });

  it('handles AI-off cleanly and sweeps stale requested attachments to failed AI_TIMEOUT', async () => {
    const o = await org();
    const autoAtt = await storeAttachment(o, {
      threadId: 'ai-off-auto',
      kind: 'audio',
      path: '/ai-off-auto.ogg',
      type: 'audio/ogg',
      body: OGG_BYTES,
      fileName: 'thoai.ogg',
      durationSeconds: 10,
      attachmentAiEnabled: true,
    });
    // Outbox relay resets auto-enqueued rows cleanly back to none when AI is not configured.
    await resetAttachmentAiUnconfigured(worker, { orgId: o.orgId, attachmentId: autoAtt.attachmentId });
    const afterReset = await rt.query<ConversationDetail>('kernel.conversation.get', { conversationId: autoAtt.conversationId }, { actor: asUser(o.owner), orgId: o.orgId });
    expect(afterReset.messages[0]?.attachments[0]).toMatchObject({
      id: autoAtt.attachmentId,
      state: 'stored',
      aiState: 'none',
      aiNote: null,
      aiErrorCode: null,
    });

    // Explicit AI request when AI is unconfigured settles as failed with AI_OFF.
    const explicitAtt = await storeAttachment(o, {
      threadId: 'ai-off-explicit',
      kind: 'file',
      path: '/ai-off-explicit.pdf',
      type: 'application/pdf',
      body: PDF_BYTES,
      fileName: 'don-hang.pdf',
    });
    await failAttachmentAiUnconfigured(worker, { orgId: o.orgId, attachmentId: explicitAtt.attachmentId });
    const afterFail = await rt.query<ConversationDetail>('kernel.conversation.get', { conversationId: explicitAtt.conversationId }, { actor: asUser(o.owner), orgId: o.orgId });
    expect(afterFail.messages[0]?.attachments[0]).toMatchObject({
      id: explicitAtt.attachmentId,
      state: 'stored',
      aiState: 'failed',
      aiNote: null,
      aiErrorCode: 'AI_OFF',
    });

    // Stale requested attachment (> 15 minutes old) is settled by sweepConversationDrafts to failed AI_TIMEOUT.
    const staleAtt = await storeAttachment(o, {
      threadId: 'stale-req',
      kind: 'audio',
      path: '/stale-req.ogg',
      type: 'audio/ogg',
      body: OGG_BYTES,
      fileName: 'thoai-treo.ogg',
      durationSeconds: 8,
      attachmentAiEnabled: true,
    });
    await rows(
      "UPDATE ludy_kernel.conversation_attachment SET ai_requested_at = now() - interval '20 minutes' WHERE org_id = $1 AND id = $2",
      [o.orgId, staleAtt.attachmentId],
    );
    const swept = await sweepConversationDrafts({ workerDb, force: true });
    expect(swept.settled).toBeGreaterThanOrEqual(1);
    const afterSweep = await rt.query<ConversationDetail>('kernel.conversation.get', { conversationId: staleAtt.conversationId }, { actor: asUser(o.owner), orgId: o.orgId });
    expect(afterSweep.messages[0]?.attachments[0]).toMatchObject({
      id: staleAtt.attachmentId,
      aiState: 'failed',
      aiErrorCode: 'AI_TIMEOUT',
      aiNote: null,
    });
  });

  it('includes ai_note in PDPL find without duplicates, erases it with the person, and refuses AI lifecycle commands for erased parties', async () => {
    const o = await org();
    const att = await storeAttachment(o, {
      threadId: 'pdpl-ai',
      kind: 'audio',
      path: '/pdpl-ai.ogg',
      type: 'audio/ogg',
      body: OGG_BYTES,
      fileName: 'thoai-khach.ogg',
      durationSeconds: 15,
    });
    const fakeFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ text: 'Số điện thoại của anh Minh là 0987654321, giao hàng quận 3.' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    const noopExtract: ExtractClient = {
      extract: async () => ({ ok: false, code: 'invalid', message: 'unused' }),
    };
    expect(
      await runConversationAttachmentAi(
        {
          runtime: worker,
          store,
          extract: noopExtract,
          transcribe: { provider: { baseURL: 'https://ai.example/v1', apiKey: 'test', model: 'whisper-1', fetch: fakeFetch } },
          meter: { admit: async () => undefined, record: async () => undefined },
        },
        { orgId: o.orgId, conversationId: att.conversationId, attachmentId: att.attachmentId, mediaKind: 'audio', action: 'attachment_ai' },
      ),
    ).toBe('ready');

    // Link a person party matching the same phone so both ai_note and linked-person PDPL lookup hit the same attachment.
    const partyId = randomUUID();
    await rows("INSERT INTO ludy_kernel.party (org_id, id, kind, name, phone) VALUES ($1, $2, 'person', 'Anh Minh', '0987654321')", [o.orgId, partyId]);
    await rows('UPDATE ludy_kernel.conversation SET party_id = $1 WHERE org_id = $2 AND id = $3', [partyId, o.orgId, att.conversationId]);

    const found = await rt.execute<{ matches: Array<{ column: string; rowId: string; row: Record<string, unknown> }> }>(
      'kernel.personal_data.find',
      { value: '0987654321' },
      { actor: asUser(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    const attMatches = found.matches.filter((m) => m.column.startsWith('ludy_kernel.conversation_attachment.'));
    expect(attMatches).toHaveLength(1);
    expect(attMatches[0]?.rowId).toBe(att.attachmentId);
    expect(JSON.stringify(attMatches[0]?.row)).not.toContain('storage_key');
    expect(JSON.stringify(attMatches[0]?.row)).not.toContain('source_url');

    // Erased-party 5-way refusal: once linked party is erased, every AI command refuses without processing or writing.
    await rows('UPDATE ludy_kernel.party SET erased_at = now() WHERE org_id = $1 AND id = $2', [o.orgId, partyId]);
    await expect(
      rt.execute('kernel.conversation.attachment_ai_request', { attachmentId: att.attachmentId, retry: true }, { actor: asUser(o.owner), orgId: o.orgId }),
    ).rejects.toMatchObject({ code: 'ATTACHMENT_NOT_FOUND' });
    expect(
      await worker.execute<{ queued: boolean }>('kernel.conversation.attachment_ai_enqueue', { attachmentId: att.attachmentId }, { actor: SYSTEM, orgId: o.orgId }),
    ).toEqual({ queued: false });
    expect(
      await worker.execute<unknown>('kernel.conversation.attachment_ai_begin', { attachmentId: att.attachmentId, retry: true }, { actor: SYSTEM, orgId: o.orgId }),
    ).toBeNull();
    expect(
      await worker.execute<{ recorded: boolean }>(
        'kernel.conversation.attachment_ai_record',
        { outcome: 'failed', attachmentId: att.attachmentId, code: 'AI_ERROR' },
        { actor: SYSTEM, orgId: o.orgId },
      ),
    ).toEqual({ recorded: false });

    // Restore erased_at so kernel.personal_data.erase deletes the attachment row (including ai_note) and dooms its blob.
    await rows('UPDATE ludy_kernel.party SET erased_at = NULL WHERE org_id = $1 AND id = $2', [o.orgId, partyId]);
    await rt.execute(
      'kernel.personal_data.erase',
      { value: '0987654321' },
      { actor: asMfa(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    const left = await rows<{ id: string }>('SELECT id FROM ludy_kernel.conversation_attachment WHERE org_id = $1 AND id = $2', [o.orgId, att.attachmentId]);
    expect(left).toEqual([]);
    const doomed = await rows<{ storage_key: string }>('SELECT storage_key FROM ludy_kernel.conversation_blob_doomed');
    expect(doomed.map((d) => d.storage_key)).toContain(att.storageKey);
  });
});
