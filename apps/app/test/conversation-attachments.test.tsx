// SPDX-License-Identifier: AGPL-3.0-only
// Customer conversation attachments UI (#9833): audio player with duration, video player with poster,
// PDF/Office file chip with name, size and 44 px download target (never inline), refusal states,
// tainted Dy voice-note transcript & PDF/Office summary cards with AI-off fallback, and zero "Hỏi Dy" chat buttons.
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { ConversationAttachmentView } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';

vi.mock('../src/lib/api.ts', () => ({
  client: {
    conversations: {
      attachmentAiRequest: vi.fn().mockResolvedValue({ attachmentId: 'a-1', queued: true }),
    },
  },
  errorMessage: (e: unknown) => String(e),
  fetchConversationImage: () => Promise.reject(new Error('not called')),
}));
vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ aiEnabled: true }),
}));
vi.mock('@tanstack/react-query', () => ({
  useQuery: () => ({ data: undefined, isError: false, isLoading: false }),
  useMutation: () => ({ mutate: () => undefined, isPending: false, error: null, reset: () => undefined }),
}));

const { MessageAttachment, formatAttachmentDuration, attachmentFileTypeBadge, defaultDownloadFilename } = await import(
  '../src/components/conversation-attachments.tsx'
);

const AI_NONE = { aiState: 'none' as const, aiNote: null, aiTainted: false, aiErrorCode: null };

const render = (
  attachment: ConversationAttachmentView,
  locale: 'vi' | 'en' = 'vi',
  opts: { aiOn?: boolean; canWrite?: boolean } = {},
) =>
  renderToStaticMarkup(
    <IntlProvider locale={locale} messages={catalog(locale)}>
      <MessageAttachment attachment={attachment} enabled aiOn={opts.aiOn} canWrite={opts.canWrite} />
    </IntlProvider>,
  );

describe('MessageAttachment (#9833)', () => {
  it('renders an audio card with duration, formatted size, accessible download button, and 44 px touch class', () => {
    const html = render({
      id: 'a-audio',
      mediaKind: 'audio',
      state: 'stored',
      contentType: 'audio/ogg',
      fileName: 'thoai-khach.ogg',
      sizeBytes: 32_768,
      width: null,
      height: null,
      durationSeconds: 75,
      failureCode: null,
      ...AI_NONE,
    });
    expect(html).toContain('data-testid="conversation-audio-card"');
    expect(html).toContain('thoai-khach.ogg');
    expect(html).toContain('1:15');
    expect(html).toContain('32 KB');
    expect(html).toContain('max-sm:min-h-11');
    expect(html).toContain('data-testid="conversation-attachment-download"');
    expect(html).not.toContain('Hỏi Dy');
  });

  it('renders a video card with poster and click-to-load control for videos above 2 MiB', () => {
    const html = render({
      id: 'a-video',
      mediaKind: 'video',
      state: 'stored',
      contentType: 'video/mp4',
      fileName: 'kiem-hang.mp4',
      sizeBytes: 5 * 1024 * 1024,
      width: null,
      height: null,
      durationSeconds: 22,
      failureCode: null,
      ...AI_NONE,
    });
    expect(html).toContain('data-testid="conversation-video-card"');
    expect(html).toContain('data:image/svg+xml');
    expect(html).toContain('data-testid="conversation-video-load"');
    expect(html).toContain('kiem-hang.mp4');
    expect(html).toContain('0:22');
    expect(html).toContain('max-sm:min-h-11');
    expect(html).not.toContain('Hỏi Dy');
  });

  it('renders a PDF/Office file chip with badge, filename, size, and 44 px download button without inline iframe', () => {
    const html = render({
      id: 'a-pdf',
      mediaKind: 'file',
      state: 'stored',
      contentType: 'application/pdf',
      fileName: 'bao-gia.pdf',
      sizeBytes: 245_760,
      width: null,
      height: null,
      durationSeconds: null,
      failureCode: null,
      ...AI_NONE,
    });
    expect(html).toContain('data-testid="conversation-file-chip"');
    expect(html).toContain('PDF');
    expect(html).toContain('bao-gia.pdf');
    expect(html).toContain('240 KB');
    expect(html).toContain('data-testid="conversation-attachment-download"');
    expect(html).toContain('max-sm:min-h-11');
    expect(html).not.toContain('<iframe');
    expect(html).not.toContain('<embed');
    expect(html).not.toContain('Hỏi Dy');
  });

  it('renders on-demand AI buttons when AI is on and user can write, and hides them when AI is off or viewer is read-only', () => {
    const audio: ConversationAttachmentView = {
      id: 'a-voice',
      mediaKind: 'audio',
      state: 'stored',
      contentType: 'audio/ogg',
      fileName: 'thoai.ogg',
      sizeBytes: 12_000,
      width: null,
      height: null,
      durationSeconds: 18,
      failureCode: null,
      ...AI_NONE,
    };
    const file: ConversationAttachmentView = {
      id: 'a-doc',
      mediaKind: 'file',
      state: 'stored',
      contentType: 'application/pdf',
      fileName: 'hop-dong.pdf',
      sizeBytes: 42_000,
      width: null,
      height: null,
      durationSeconds: null,
      failureCode: null,
      ...AI_NONE,
    };

    const audioOn = render(audio, 'vi', { aiOn: true, canWrite: true });
    expect(audioOn).toContain('data-testid="conversation-attachment-ai-request"');
    expect(audioOn).toContain('Chép lời thoại');
    expect(audioOn).toContain('max-sm:min-h-11');
    expect(audioOn).not.toContain('Hỏi Dy');

    const fileOn = render(file, 'vi', { aiOn: true, canWrite: true });
    expect(fileOn).toContain('data-testid="conversation-attachment-ai-request"');
    expect(fileOn).toContain('Tóm tắt tệp');
    expect(fileOn).not.toContain('Hỏi Dy');

    // Core playback and file download work cleanly with AI off and zero AI buttons.
    const audioOff = render(audio, 'vi', { aiOn: false, canWrite: true });
    expect(audioOff).toContain('data-testid="conversation-audio-card"');
    expect(audioOff).toContain('data-testid="conversation-attachment-download"');
    expect(audioOff).not.toContain('data-testid="conversation-attachment-ai-request"');

    const fileOff = render(file, 'vi', { aiOn: false, canWrite: true });
    expect(fileOff).toContain('data-testid="conversation-file-chip"');
    expect(fileOff).toContain('data-testid="conversation-attachment-download"');
    expect(fileOff).not.toContain('data-testid="conversation-attachment-ai-request"');

    // Read-only viewer never sees write action button.
    const viewerHtml = render(audio, 'vi', { aiOn: true, canWrite: false });
    expect(viewerHtml).not.toContain('data-testid="conversation-attachment-ai-request"');
  });

  it('renders pending Skeleton state, ready tainted DisclosureCard in VI and EN, and failed retry card without raw <details>', () => {
    const pendingHtml = render(
      {
        id: 'a-pending',
        mediaKind: 'audio',
        state: 'stored',
        contentType: 'audio/ogg',
        fileName: 'thoai.ogg',
        sizeBytes: 8_000,
        width: null,
        height: null,
        durationSeconds: 9,
        failureCode: null,
        aiState: 'requested',
        aiNote: null,
        aiTainted: false,
        aiErrorCode: null,
      },
      'vi',
      { aiOn: true, canWrite: true },
    );
    expect(pendingHtml).toContain('data-testid="conversation-attachment-ai-pending"');
    expect(pendingHtml).toContain('aria-busy="true"');
    expect(pendingHtml).toContain('Đang chép lời thoại');

    const readyVi = render(
      {
        id: 'a-ready-audio',
        mediaKind: 'audio',
        state: 'stored',
        contentType: 'audio/ogg',
        fileName: 'thoai.ogg',
        sizeBytes: 8_000,
        width: null,
        height: null,
        durationSeconds: 9,
        failureCode: null,
        aiState: 'ready',
        aiNote: 'Em hỏi báo giá gói 10 hộp cà phê rang xay.',
        aiTainted: true,
        aiErrorCode: null,
      },
      'vi',
      { aiOn: false, canWrite: false },
    );
    expect(readyVi).toContain('data-testid="conversation-attachment-ai-card"');
    expect(readyVi).toContain('data-testid="conversation-attachment-ai-badge"');
    expect(readyVi).toContain('AI tạo · cần kiểm tra');
    expect(readyVi).toContain('Lời thoại tự động');
    expect(readyVi).not.toContain('<details');
    expect(readyVi).not.toContain('Hỏi Dy');

    const readyEn = render(
      {
        id: 'a-ready-file',
        mediaKind: 'file',
        state: 'stored',
        contentType: 'application/pdf',
        fileName: 'quote.pdf',
        sizeBytes: 18_000,
        width: null,
        height: null,
        durationSeconds: null,
        failureCode: null,
        aiState: 'ready',
        aiNote: 'Customer requests a quote for 10 boxes before Friday.',
        aiTainted: true,
        aiErrorCode: null,
      },
      'en',
      { aiOn: true, canWrite: true },
    );
    expect(readyEn).toContain('data-testid="conversation-attachment-ai-card"');
    expect(readyEn).toContain('File summary');
    expect(readyEn).toContain('AI generated · verify');

    const failedBudget = render(
      {
        id: 'a-fail-budget',
        mediaKind: 'file',
        state: 'stored',
        contentType: 'application/pdf',
        fileName: 'quote.pdf',
        sizeBytes: 18_000,
        width: null,
        height: null,
        durationSeconds: null,
        failureCode: null,
        aiState: 'failed',
        aiNote: null,
        aiTainted: false,
        aiErrorCode: 'AI_BUDGET',
      },
      'vi',
      { aiOn: true, canWrite: true },
    );
    expect(failedBudget).toContain('data-testid="conversation-attachment-ai-failed"');
    expect(failedBudget).toContain('data-ai-error-code="AI_BUDGET"');
    expect(failedBudget).toContain('data-testid="conversation-attachment-ai-retry"');
    expect(failedBudget).toContain('role="status"');

    // When AI is off, an AI_OFF error banner is hidden so core playback/download stays clean.
    const failedAiOff = render(
      {
        id: 'a-fail-off',
        mediaKind: 'audio',
        state: 'stored',
        contentType: 'audio/ogg',
        fileName: 'thoai.ogg',
        sizeBytes: 8_000,
        width: null,
        height: null,
        durationSeconds: 9,
        failureCode: null,
        aiState: 'failed',
        aiNote: null,
        aiTainted: false,
        aiErrorCode: 'AI_OFF',
      },
      'vi',
      { aiOn: false, canWrite: true },
    );
    expect(failedAiOff).not.toContain('data-testid="conversation-attachment-ai-failed"');
  });

  it('renders accessible refusal cards for TOO_LARGE and UNSUPPORTED_TYPE in Vietnamese and English', () => {
    const tooLargeVi = render({
      id: 'a-big',
      mediaKind: 'video',
      state: 'failed',
      contentType: null,
      fileName: 'clip-dai.mp4',
      sizeBytes: null,
      width: null,
      height: null,
      durationSeconds: null,
      failureCode: 'TOO_LARGE',
      ...AI_NONE,
    });
    expect(tooLargeVi).toContain('role="status"');
    expect(tooLargeVi).toContain('data-failure-code="TOO_LARGE"');
    expect(tooLargeVi).toContain('clip-dai.mp4');
    expect(tooLargeVi).toContain('vượt quá dung lượng');

    const badEn = render(
      {
        id: 'a-bad',
        mediaKind: 'file',
        state: 'failed',
        contentType: null,
        fileName: 'payload.svg',
        sizeBytes: null,
        width: null,
        height: null,
        durationSeconds: null,
        failureCode: 'UNSUPPORTED_TYPE',
        ...AI_NONE,
      },
      'en',
    );
    expect(badEn).toContain('data-failure-code="UNSUPPORTED_TYPE"');
    expect(badEn).toContain('not supported');
  });

  it('formats durations, file type badges, and neutralizes spoofed or bidi download extensions', () => {
    expect(formatAttachmentDuration(0)).toBe('0:00');
    expect(formatAttachmentDuration(65)).toBe('1:05');
    expect(formatAttachmentDuration(null)).toBeNull();
    expect(attachmentFileTypeBadge('application/pdf')).toBe('PDF');
    expect(attachmentFileTypeBadge('application/vnd.openxmlformats-officedocument.wordprocessingml.document')).toBe('DOCX');
    expect(attachmentFileTypeBadge('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')).toBe('XLSX');
    expect(attachmentFileTypeBadge('application/vnd.openxmlformats-officedocument.presentationml.presentation')).toBe('PPTX');
    expect(
      defaultDownloadFilename({
        id: 'a1',
        mediaKind: 'file',
        state: 'stored',
        contentType: 'application/pdf',
        fileName: 'bao-gia.html',
        sizeBytes: 100,
        width: null,
        height: null,
        durationSeconds: null,
        failureCode: null,
        ...AI_NONE,
      }),
    ).toBe('bao-gia.html.pdf');
    expect(
      defaultDownloadFilename({
        id: 'a2',
        mediaKind: 'file',
        state: 'stored',
        contentType: 'application/pdf',
        fileName: 'doc_\u202Efdp.exe',
        sizeBytes: 100,
        width: null,
        height: null,
        durationSeconds: null,
        failureCode: null,
        ...AI_NONE,
      }),
    ).toBe('doc_ fdp.exe.pdf');
  });
});
