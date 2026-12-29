// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for outbound media sending across conversation channel adapters (#13812).
import { describe, expect, it, vi } from 'vitest';
import { SandboxConversations, type OutboundConversationAttachment } from '../src/conversation.ts';
import { FacebookPageConversations, InstagramConversations } from '../src/meta-conversation.ts';
import { TelegramConversations } from '../src/telegram-conversation.ts';
import { WhatsAppConversations } from '../src/whatsapp-conversation.ts';
import { ZaloConversations } from '../src/zalo.ts';

const PNG: OutboundConversationAttachment = {
  kind: 'image',
  contentType: 'image/png',
  fileName: 'photo.png',
  bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
};
const PDF: OutboundConversationAttachment = {
  kind: 'file',
  contentType: 'application/pdf',
  fileName: 'quote.pdf',
  bytes: new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37]),
};
const VIDEO: OutboundConversationAttachment = {
  kind: 'video',
  contentType: 'video/mp4',
  fileName: 'clip.mp4',
  bytes: new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]),
};
const RECENT = new Date().toISOString();

describe('outbound media reply adapters (#13812)', () => {
  it('SandboxConversations accepts media-only replies and records attachmentCount', async () => {
    const sbx = new SandboxConversations();
    const res = await sbx.reply({
      externalAccountId: 'sbx-1',
      secret: JSON.stringify({ accessToken: 'sbx_token_1' }),
      kind: 'direct',
      threadId: 't1',
      postId: null,
      contactId: 'c1',
      text: '',
      attachments: [PNG, PDF],
      callKey: 'k1',
    });
    expect(res.kind).toBe('accepted');
    expect(sbx.replies[0]?.attachmentCount).toBe(2);
  });

  it('FacebookPageConversations sends Messenger multipart attachment and rejects comment media', async () => {
    const call = vi.fn(async () => ({ message_id: 'mid.1' }));
    const fb = new FacebookPageConversations({ call } as never);
    const commentRes = await fb.reply({
      externalAccountId: '123456',
      secret: JSON.stringify({ accessToken: 'tok_fb' }),
      kind: 'comment_thread',
      threadId: '123456_789',
      postId: '123456_111',
      contactId: '999',
      text: 'hi',
      attachments: [PNG],
      callKey: 'k-fb-c',
    });
    expect(commentRes).toEqual({ kind: 'rejected', error: 'bad_request', code: 'FB_COMMENT_MEDIA_UNSUPPORTED' });
    expect(call).not.toHaveBeenCalled();

    const dmRes = await fb.reply({
      externalAccountId: '123456',
      secret: JSON.stringify({ accessToken: 'tok_fb' }),
      kind: 'direct',
      threadId: '555666',
      postId: null,
      contactId: '555666',
      lastInboundAt: RECENT,
      text: '',
      attachments: [PDF],
      callKey: 'k-fb-dm',
    });
    expect(dmRes).toEqual({ kind: 'accepted', externalId: 'mid.1' });
    expect(call).toHaveBeenCalledTimes(1);
    const firstCall = call.mock.calls[0] as unknown as [string, string, { multipart?: FormData }];
    expect(firstCall[1]).toBe('123456/messages');
    expect(firstCall[2].multipart).toBeInstanceOf(FormData);
  });

  it('FacebookPageConversations reports unknown FB_PARTIAL_MEDIA when text succeeded and media fails', async () => {
    const call = vi
      .fn()
      .mockResolvedValueOnce({ message_id: 'mid.text' })
      .mockRejectedValueOnce(new Error('network drop'));
    const fb = new FacebookPageConversations({ call } as never);
    const res = await fb.reply({
      externalAccountId: '123456',
      secret: JSON.stringify({ accessToken: 'tok_fb' }),
      kind: 'direct',
      threadId: '555666',
      postId: null,
      contactId: '555666',
      lastInboundAt: RECENT,
      text: 'Here is your photo',
      attachments: [PNG],
      callKey: 'k-fb-partial',
    });
    expect(res).toEqual({ kind: 'unknown', code: 'FB_PARTIAL_MEDIA', externalIds: ['mid.text'] });
  });

  it('InstagramConversations rejects PDF, requires pageId, and uploads image via message_attachments', async () => {
    const call = vi.fn(async (_m: string, path: string) =>
      path.endsWith('/message_attachments') ? { attachment_id: 'att_1' } : { message_id: 'ig_mid_1' },
    );
    const ig = new InstagramConversations({ call } as never);
    const pdfRes = await ig.reply({
      externalAccountId: '17841400',
      secret: JSON.stringify({ accessToken: 'tok_ig', pageId: '123456' }),
      kind: 'direct',
      threadId: '98765',
      postId: null,
      contactId: '98765',
      lastInboundAt: RECENT,
      text: '',
      attachments: [PDF],
      callKey: 'k-ig-pdf',
    });
    expect(pdfRes).toEqual({ kind: 'rejected', error: 'bad_request', code: 'IG_FILE_NOT_SUPPORTED' });

    const noPageRes = await ig.reply({
      externalAccountId: '17841400',
      secret: JSON.stringify({ accessToken: 'tok_ig' }),
      kind: 'direct',
      threadId: '98765',
      postId: null,
      contactId: '98765',
      lastInboundAt: RECENT,
      text: '',
      attachments: [PNG],
      callKey: 'k-ig-nopage',
    });
    expect(noPageRes).toEqual({ kind: 'rejected', error: 'bad_request', code: 'IG_MEDIA_NO_PAGE_ID' });

    const okRes = await ig.reply({
      externalAccountId: '17841400',
      secret: JSON.stringify({ accessToken: 'tok_ig', pageId: '123456' }),
      kind: 'direct',
      threadId: '98765',
      postId: null,
      contactId: '98765',
      lastInboundAt: RECENT,
      text: '',
      attachments: [PNG],
      callKey: 'k-ig-ok',
    });
    expect(okRes).toEqual({ kind: 'accepted', externalId: 'ig_mid_1' });
    expect(call).toHaveBeenCalledTimes(2);
  });

  it('WhatsAppConversations uploads media then sends document and enforces 16MB video limit', async () => {
    const call = vi.fn(async (_m: string, path: string) =>
      path.endsWith('/media') ? { id: 'wa_media_1' } : { messages: [{ id: 'wamid.1' }] },
    );
    const wa = new WhatsAppConversations({ call } as never);
    const bigVideo: OutboundConversationAttachment = {
      ...VIDEO,
      bytes: new Uint8Array(16 * 1024 * 1024 + 1),
    };
    const bigRes = await wa.reply({
      externalAccountId: '100200300',
      secret: JSON.stringify({ accessToken: 'a'.repeat(30), wabaId: '400500600' }),
      kind: 'direct',
      threadId: '84901234567',
      postId: null,
      contactId: '84901234567',
      lastInboundAt: RECENT,
      text: '',
      attachments: [bigVideo],
      callKey: 'k-wa-big',
    });
    expect(bigRes).toEqual({ kind: 'rejected', error: 'bad_request', code: 'WA_VIDEO_TOO_LARGE' });
    expect(call).not.toHaveBeenCalled();

    const okRes = await wa.reply({
      externalAccountId: '100200300',
      secret: JSON.stringify({ accessToken: 'a'.repeat(30), wabaId: '400500600' }),
      kind: 'direct',
      threadId: '84901234567',
      postId: null,
      contactId: '84901234567',
      lastInboundAt: RECENT,
      text: 'Quote attached',
      attachments: [PDF],
      callKey: 'k-wa-ok',
    });
    expect(okRes).toEqual({ kind: 'accepted', externalId: 'wamid.1' });
    expect(call).toHaveBeenCalledTimes(2);
  });

  it('TelegramConversations sends photo/video/document with caption', async () => {
    const requests: Array<{ url: string; body: BodyInit | null | undefined }> = [];
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      requests.push({ url: String(input), body: init?.body });
      return new Response(JSON.stringify({ ok: true, result: { message_id: 42 } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    const tg = new TelegramConversations({ fetch: fetchMock as typeof fetch, sleep: async () => undefined });
    const res = await tg.reply({
      externalAccountId: '100',
      secret: JSON.stringify({ botToken: '123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11' }),
      kind: 'direct',
      threadId: '999888',
      postId: null,
      contactId: '999888',
      text: 'Caption text',
      attachments: [PDF],
      callKey: 'k-tg-ok',
    });
    expect(res).toEqual({ kind: 'accepted', externalId: '999888:42' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(requests[0]?.url).toContain('/sendDocument');
    expect(requests[0]?.body).toBeInstanceOf(FormData);
    const form = requests[0]?.body as FormData;
    expect(form.get('caption')).toBe('Caption text');
    expect((form.get('document') as File | null)?.name).toBe('quote.pdf');
  });

  it('ZaloConversations rejects video, uploads image/file, and sends CS attachment', async () => {
    const calls: string[] = [];
    let zaloSendCount = 0;
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      calls.push(url);
      if (url.includes('oa/upload/image')) {
        return new Response(JSON.stringify({ error: 0, data: { attachment_id: 'zalo_img_1' } }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.includes('oa/upload/file')) {
        return new Response(JSON.stringify({ error: 0, data: { token: 'zalo_file_tok' } }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      zaloSendCount += 1;
      return new Response(JSON.stringify({ error: 0, data: { message_id: `zalo_msg_${zaloSendCount}` } }), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    const zalo = new ZaloConversations(
      { appId: '1', secretKey: 's', redirectUri: 'https://example.test/cb', hubBacked: true } as never,
      fetchMock as typeof fetch,
    );
    const videoRes = await zalo.reply({
      externalAccountId: 'oa_1',
      secret: JSON.stringify({ accessToken: 'z'.repeat(20) }),
      kind: 'direct',
      threadId: 'u_1',
      postId: null,
      contactId: 'u_1',
      text: '',
      attachments: [VIDEO],
      callKey: 'k-zalo-video',
    });
    expect(videoRes).toEqual({ kind: 'rejected', error: 'bad_request', code: 'ZALO_VIDEO_NOT_SUPPORTED' });
    expect(fetchMock).not.toHaveBeenCalled();

    const okRes = await zalo.reply({
      externalAccountId: 'oa_1',
      secret: JSON.stringify({ accessToken: 'z'.repeat(20) }),
      kind: 'direct',
      threadId: 'u_1',
      postId: null,
      contactId: 'u_1',
      text: '',
      attachments: [PNG, PDF],
      callKey: 'k-zalo-ok',
    });
    expect(okRes).toEqual({ kind: 'accepted', externalId: 'zalo_msg_1', externalIds: ['zalo_msg_1', 'zalo_msg_2'] });
    expect(calls).toHaveLength(4);
  });

  it('converts media upload timeouts (no part sent yet) into retryable rejected errors', async () => {
    const waTimeout = vi.fn(async () => {
      throw new Error('timeout');
    });
    const wa = new WhatsAppConversations({ call: waTimeout } as never);
    const waRes = await wa.reply({
      externalAccountId: '100200300',
      secret: JSON.stringify({ accessToken: 'a'.repeat(30), wabaId: '400500600' }),
      kind: 'direct',
      threadId: '84901234567',
      postId: null,
      contactId: '84901234567',
      lastInboundAt: RECENT,
      text: '',
      attachments: [PNG],
      callKey: 'k-wa-upload-timeout',
    });
    expect(waRes).toEqual({ kind: 'rejected', error: 'transient', code: 'WA_MEDIA_UPLOAD_FAILED' });

    const igTimeout = vi.fn(async () => {
      throw new Error('timeout');
    });
    const ig = new InstagramConversations({ call: igTimeout } as never);
    const igRes = await ig.reply({
      externalAccountId: '17841400',
      secret: JSON.stringify({ accessToken: 'tok_ig', pageId: '123456' }),
      kind: 'direct',
      threadId: '98765',
      postId: null,
      contactId: '98765',
      lastInboundAt: RECENT,
      text: '',
      attachments: [PNG],
      callKey: 'k-ig-upload-timeout',
    });
    expect(igRes).toEqual({ kind: 'rejected', error: 'transient', code: 'IG_MEDIA_UPLOAD_FAILED' });

    const zaloTimeout = vi.fn(async () => {
      throw new Error('timeout');
    });
    const zalo = new ZaloConversations(
      { appId: '1', secretKey: 's', redirectUri: 'https://example.test/cb', hubBacked: true } as never,
      zaloTimeout as typeof fetch,
    );
    const zaloRes = await zalo.reply({
      externalAccountId: 'oa_1',
      secret: JSON.stringify({ accessToken: 'z'.repeat(20) }),
      kind: 'direct',
      threadId: 'u_1',
      postId: null,
      contactId: 'u_1',
      text: '',
      attachments: [PNG],
      callKey: 'k-zalo-upload-timeout',
    });
    expect(zaloRes).toEqual({ kind: 'rejected', error: 'transient', code: 'ZALO_MEDIA_UPLOAD_FAILED' });
  });
});
