// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import {
  AI_FEATURES,
  ConversationAudioReader,
  ConversationWriter,
  formatVoiceNoteTranscript,
  neutralFileName,
  projectedUsage,
  withAiScope,
  type AiCall,
  type AiConfig,
  type AiMeter,
  type TranscribeConfig,
} from '../src/index.ts';

const STUB_CONFIG: AiConfig = { baseURL: 'http://127.0.0.1:1/v1', apiKey: null, model: 'stub', maxRetries: 0 };

function recordingMeter(): { meter: AiMeter; admits: AiCall[]; settled: number } {
  const admits: AiCall[] = [];
  let settled = 0;
  const meter: AiMeter = {
    admit: async (call) => {
      admits.push(call);
    },
    record: async () => {
      settled += 1;
    },
  };
  return { meter, admits, get settled() { return settled; } };
}

describe('Dy inbox attachment AI (#9833)', () => {
  it('registers both attachment AI features under conversation and keeps transcribe on OWN_RULE', () => {
    expect(AI_FEATURES['conversation.attachment_transcribe']).toBe('conversation');
    expect(AI_FEATURES['conversation.attachment_summary']).toBe('conversation');
    expect(projectedUsage({ feature: 'conversation.attachment_transcribe' })).toBeUndefined();
    expect(projectedUsage({ feature: 'conversation.attachment_summary' })).toEqual({
      inputTokens: 4_000,
      outputTokens: 8_192,
    });
    expect(neutralFileName('audio/aac')).toBe('audio.aac');
    expect(neutralFileName('audio/amr')).toBe('audio.amr');
  });

  it('ConversationAudioReader meters audio seconds and strips stealth controls', async () => {
    const rec = recordingMeter();
    const config: TranscribeConfig = {
      baseURL: 'https://transcribe.example/v1',
      apiKey: 'test-key',
      model: 'whisper-1',
      fetch: async () =>
        new Response(
          JSON.stringify({
            text: 'Chào shop\u200B, gửi giúp mình 2 hộp cà phê.',
            segments: [{ start: 0, end: 5.5, speaker: 'Khách', text: 'Chào shop\u200B, gửi giúp mình 2 hộp cà phê.' }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    };
    const reader = new ConversationAudioReader(config);
    const out = await withAiScope({ orgId: 'org-1', meter: rec.meter }, () =>
      reader.readVoiceNote({
        audio: new Uint8Array([1, 2, 3, 4]),
        mimeType: 'audio/ogg',
        language: 'vi',
        lengthSeconds: 12,
        offsetSeconds: 0,
      }),
    );
    expect(out.transcript).toBe('Chào shop, gửi giúp mình 2 hộp cà phê.');
    expect(rec.admits).toEqual([
      {
        feature: 'conversation.attachment_transcribe',
        module: 'conversation',
        orgId: 'org-1',
        agentId: null,
        memberRunId: null,
        expected: { inputTokens: 0, outputTokens: 0, audioSeconds: 12 },
      },
    ]);
    expect(rec.settled).toBe(1);
    expect(formatVoiceNoteTranscript([{ startSeconds: 0, endSeconds: 2, speakerLabel: 'A', text: 'A\u202E B' }])).toBe('A B');
    // UTF-16 length cap never exceeds maxChars even when astral/emoji characters are present.
    const emojiTranscript = formatVoiceNoteTranscript([{ startSeconds: 0, endSeconds: 2, speakerLabel: 'A', text: '😀'.repeat(5000) }]);
    expect(emojiTranscript.length).toBeLessThanOrEqual(8000);
    expect(emojiTranscript.length % 2).toBe(0);
  });

  it('ConversationWriter.summarizeAttachment accepts a clean qualitative Vietnamese summary and refuses ungrounded money, links, phones, or directives', async () => {
    const cleanWriter = new ConversationWriter(
      STUB_CONFIG,
      undefined,
      async () => ({
        output: {
          summary: 'Tệp báo giá 2 mặt hàng cà phê rang xay từ khách hàng. Mở tệp gốc để kiểm tra đơn giá và tổng tiền.',
        },
        usage: { inputTokens: 120, outputTokens: 40 },
      }),
    );
    const ok = await cleanWriter.summarizeAttachment({
      text: 'Báo giá khách hàng gồm 2 mặt hàng cà phê rang xay, giao tại quận 1.',
      fileName: 'bao-gia.pdf',
      contentType: 'application/pdf',
      language: 'vi',
    });
    expect(ok).toEqual({
      kind: 'summary',
      summary: 'Tệp báo giá 2 mặt hàng cà phê rang xay từ khách hàng. Mở tệp gốc để kiểm tra đơn giá và tổng tiền.',
    });

    const empty = await cleanWriter.summarizeAttachment({
      text: '   ',
      fileName: 'empty.pdf',
      contentType: 'application/pdf',
    });
    expect(empty).toEqual({ kind: 'none', code: 'EMPTY' });

    const moneyWriter = new ConversationWriter(STUB_CONFIG, undefined, async () => ({
      output: { summary: 'Tổng đơn hàng là 500 triệu đồng và giảm 10%.' },
      usage: { inputTokens: 10, outputTokens: 10 },
    }));
    expect(
      await moneyWriter.summarizeAttachment({
        text: 'Đơn hàng cà phê 500 triệu đồng giảm 10%',
        fileName: 'order.pdf',
        contentType: 'application/pdf',
      }),
    ).toEqual({ kind: 'none', code: 'FIGURES' });

    const phoneWriter = new ConversationWriter(STUB_CONFIG, undefined, async () => ({
      output: { summary: 'Liên hệ khách qua số 0987654321 để chốt đơn.' },
      usage: { inputTokens: 10, outputTokens: 10 },
    }));
    expect(
      await phoneWriter.summarizeAttachment({
        text: 'Số điện thoại khách hàng 0987654321.',
        fileName: 'contact.docx',
        contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      }),
    ).toEqual({ kind: 'none', code: 'LINK' });
  });
});
