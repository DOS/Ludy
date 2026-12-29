// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import {
  CONVERSATION_ATTACHMENTS_MAX,
  CONVERSATION_ZALO_IMAGE_MAX_BYTES,
  conversationOutboundMediaRules,
} from '@ludy/kernel-contract';
import {
  extractClipboardMediaFiles,
  outboundAcceptAttribute,
  validateOutboundFileForChannel,
} from '../src/lib/conversation-outbound-media.ts';

describe('conversation outbound media helpers (#13812)', () => {
  it('enforces honest capability matrix per channel and kind', () => {
    expect(conversationOutboundMediaRules('facebook_page', 'comment_thread')).toMatchObject({
      supported: false,
      reason: 'comment_thread',
    });
    expect(conversationOutboundMediaRules('facebook_page', 'lead')).toMatchObject({
      supported: false,
      reason: 'lead',
    });
    expect(conversationOutboundMediaRules('tiktok_shop', 'direct')).toMatchObject({
      supported: false,
      reason: 'unsupported_channel',
    });
    expect(conversationOutboundMediaRules('instagram', 'direct').kinds).toEqual(['image', 'video']);
    expect(conversationOutboundMediaRules('zalo_oa', 'direct').kinds).toEqual(['image', 'file']);
    expect(conversationOutboundMediaRules('web_chat', 'direct').kinds).toEqual(['image', 'file', 'video']);
  });

  it('builds accept attribute from provider rules', () => {
    expect(outboundAcceptAttribute('facebook_page', 'comment_thread')).toBe('');
    expect(outboundAcceptAttribute('instagram', 'direct')).not.toContain('application/pdf');
    expect(outboundAcceptAttribute('zalo_oa', 'direct')).toContain('application/pdf');
    expect(outboundAcceptAttribute('zalo_oa', 'direct')).not.toContain('video/mp4');
    expect(outboundAcceptAttribute('whatsapp', 'direct')).toContain('image/jpeg');
    expect(outboundAcceptAttribute('whatsapp', 'direct')).not.toContain('image/webp');
    expect(outboundAcceptAttribute('whatsapp', 'direct')).not.toContain('video/webm');
    expect(outboundAcceptAttribute('instagram', 'direct')).not.toContain('image/webp');
    expect(outboundAcceptAttribute('zalo_oa', 'direct')).not.toContain('image/webp');
    expect(outboundAcceptAttribute('zalo_oa', 'direct')).not.toContain('image/gif');
  });

  it('validates file type, per-provider size caps, and attachment count', () => {
    expect(
      validateOutboundFileForChannel({
        file: { name: 'sticker.webp', type: 'image/webp', size: 1024 },
        provider: 'whatsapp',
        kind: 'direct',
        existingCount: 0,
      }),
    ).toMatchObject({ ok: false, reason: 'unsupported_type', mediaKind: 'image' });
    expect(
      validateOutboundFileForChannel({
        file: { name: 'anim.gif', type: 'image/gif', size: 1024 },
        provider: 'zalo_oa',
        kind: 'direct',
        existingCount: 0,
      }),
    ).toMatchObject({ ok: false, reason: 'unsupported_type', mediaKind: 'image' });
    expect(
      validateOutboundFileForChannel({
        file: { name: 'doc.pdf', type: 'application/pdf', size: 1024 },
        provider: 'instagram',
        kind: 'direct',
        existingCount: 0,
      }),
    ).toMatchObject({ ok: false, reason: 'unsupported_type', mediaKind: 'file' });

    expect(
      validateOutboundFileForChannel({
        file: { name: 'big.png', type: 'image/png', size: CONVERSATION_ZALO_IMAGE_MAX_BYTES + 1 },
        provider: 'zalo_oa',
        kind: 'direct',
        existingCount: 0,
      }),
    ).toMatchObject({ ok: false, reason: 'too_large', maxBytes: CONVERSATION_ZALO_IMAGE_MAX_BYTES });

    expect(
      validateOutboundFileForChannel({
        file: { name: 'ok.png', type: 'image/png', size: 1024 },
        provider: 'whatsapp',
        kind: 'direct',
        existingCount: CONVERSATION_ATTACHMENTS_MAX,
      }),
    ).toMatchObject({ ok: false, reason: 'too_many' });

    expect(
      validateOutboundFileForChannel({
        file: { name: 'quote.pdf', type: 'application/pdf', size: 2048 },
        provider: 'web_chat',
        kind: 'direct',
        existingCount: 0,
      }),
    ).toEqual({ ok: true, mediaKind: 'file' });
  });

  it('extracts pasted files from ClipboardEvent items', () => {
    const file = new File([new Uint8Array([1, 2, 3])], 'clip.png', { type: 'image/png' });
    const data = {
      items: [
        { kind: 'string', getAsFile: () => null },
        { kind: 'file', getAsFile: () => file },
      ],
      files: [],
    } as unknown as DataTransfer;
    expect(extractClipboardMediaFiles(data)).toEqual([file]);
  });
});
