// SPDX-License-Identifier: AGPL-3.0-only
// Customer conversation attachments UI (#9833): audio player with duration, video player with poster,
// PDF/Office file chip with name, size and 44 px download target (never inline), refusal states,
// and zero "Hỏi Dy" chat buttons.
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { ConversationAttachmentView } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';

vi.mock('../src/lib/api.ts', () => ({
  errorMessage: (e: unknown) => String(e),
  fetchConversationImage: () => Promise.reject(new Error('not called')),
}));
vi.mock('@tanstack/react-query', () => ({
  useQuery: () => ({ data: undefined, isError: false, isLoading: false }),
  useMutation: () => ({ mutate: () => undefined, isPending: false, error: null, reset: () => undefined }),
}));

const { MessageAttachment, formatAttachmentDuration, attachmentFileTypeBadge, defaultDownloadFilename } = await import(
  '../src/components/conversation-attachments.tsx'
);

const render = (attachment: ConversationAttachmentView, locale: 'vi' | 'en' = 'vi') =>
  renderToStaticMarkup(
    <IntlProvider locale={locale} messages={catalog(locale)}>
      <MessageAttachment attachment={attachment} enabled />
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
      }),
    ).toBe('doc_ fdp.exe.pdf');
  });
});
