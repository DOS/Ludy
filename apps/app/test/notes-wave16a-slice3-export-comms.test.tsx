// SPDX-License-Identifier: AGPL-3.0-only
// Wave 16A Slice 3 (#7874, Refs #7871): single-note .md export helpers, NotePrintDialog,
// NoteShareCommsDialog with mandatory ADR-0037 private-note guard, and EN/VI i18n parity.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_TIME_ZONE } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { noteSlugFilename, singleNoteMarkdown } from '../src/lib/notes-export.ts';

vi.mock('../src/lib/api.ts', () => {
  const queryOptions = (opts: Record<string, unknown>) => ({
    queryKey: ['mock', opts],
    queryFn: async () => ({ projects: [], channels: [], threads: [] }),
  });
  return {
    clientForOrg: () => ({
      projects: {
        comms: {
          threads: { create: vi.fn() },
          messages: { create: vi.fn() },
        },
      },
    }),
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
    orpc: {
      projects: {
        list: { queryOptions },
        comms: {
          key: () => ['projects', 'comms'],
          channels: { list: { queryOptions } },
          threads: { list: { queryOptions } },
        },
      },
    },
    queryClient: { invalidateQueries: vi.fn() },
  };
});

vi.mock('../src/lib/projects.ts', () => ({
  projectsInstalled: () => true,
}));

vi.mock('@ludy/ui/components/dialog', () => ({
  Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) => (open ? <>{children}</> : null),
  DialogContent: ({
    children,
    closeLabel: _c,
    ...rest
  }: { children?: ReactNode; closeLabel?: string } & Record<string, unknown>) => <div {...rest}>{children}</div>,
  DialogDescription: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => (
    <p {...rest}>{children}</p>
  ),
  DialogHeader: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => (
    <div {...rest}>{children}</div>
  ),
  DialogTitle: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => (
    <h2 {...rest}>{children}</h2>
  ),
}));

const { NotePrintDialog } = await import('../src/components/note-print-dialog.tsx');
const {
  NOTE_COMMS_BODY_MAX,
  NOTE_COMMS_TITLE_MAX,
  NoteShareCommsDialog,
  canSubmitNoteShareComms,
  clampCommsBody,
  clampCommsTitle,
} = await import('../src/components/note-share-comms-dialog.tsx');

const DISABLED_ATTR_RE = /\sdisabled(?:=""|\s|>)/;

function renderWithProviders(locale: 'vi' | 'en', node: ReactNode): string {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} timeZone={DEFAULT_TIME_ZONE} messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('single-note markdown export helpers (#7874)', () => {
  it('folds Vietnamese diacritics and special chars into a safe .md filename', () => {
    expect(noteSlugFilename('Báo giá Đợt 2: Khách hàng ABC!')).toBe('bao-gia-dot-2-khach-hang-abc.md');
    expect(noteSlugFilename('Kế hoạch đường đi & tiến độ')).toBe('ke-hoach-duong-di-tien-do.md');
  });

  it('falls back to note.md for empty or punctuation-only titles', () => {
    expect(noteSlugFilename('')).toBe('note.md');
    expect(noteSlugFilename('   !!! ---   ')).toBe('note.md');
  });

  it('caps long titles to 64 slug characters without trailing hyphen', () => {
    const filename = noteSlugFilename('a '.repeat(50));
    expect(filename.endsWith('.md')).toBe(true);
    const stem = filename.slice(0, -3);
    expect(stem.length).toBeLessThanOrEqual(64);
    expect(stem.endsWith('-')).toBe(false);
  });

  it('formats title, visibility, tags, updatedAt, and markdown body cleanly', () => {
    const md = singleNoteMarkdown(
      {
        title: 'Biên bản họp tuần',
        body: '## Quyết định\n- Chốt lịch phát hành thứ 6',
        visibility: 'private',
        tags: ['hop-tuan', 'san-pham'],
        updatedAt: '2026-12-10T09:00:00Z',
      },
      {
        visibility: 'Phạm vi',
        private: 'Riêng tư',
        shared: 'Dùng chung',
        tags: 'Thẻ',
        updated: 'Cập nhật',
        untitled: 'Ghi chú chưa đặt tên',
      },
    );
    expect(md).toContain('# Biên bản họp tuần');
    expect(md).toContain('- Phạm vi: Riêng tư');
    expect(md).toContain('- Thẻ: hop-tuan, san-pham');
    expect(md).toContain('- Cập nhật: 2026-12-10T09:00:00Z');
    expect(md).toContain('## Quyết định\n- Chốt lịch phát hành thứ 6\n');
  });

  it('uses untitled fallback when title is blank', () => {
    const md = singleNoteMarkdown(
      {
        title: '   ',
        body: 'Noi dung',
        visibility: 'org',
      },
      {
        visibility: 'Visibility',
        private: 'Private',
        shared: 'Shared',
        tags: 'Tags',
        updated: 'Updated',
        untitled: 'Untitled note',
      },
    );
    expect(md).toContain('# Untitled note');
    expect(md).toContain('- Visibility: Shared');
  });
});

describe('NotePrintDialog (#7874)', () => {
  it('renders printable sheet with title, visibility, tags, rendered markdown, and print trigger', () => {
    const html = renderWithProviders(
      'vi',
      <NotePrintDialog
        open
        onOpenChange={vi.fn()}
        title="Báo cáo tuần 49"
        body={'## Tóm tắt\n- Hoàn thành **Wave 16A**'}
        visibility="private"
        tags={['tuan-49', 'qa']}
        updatedAt="2026-12-10T08:30:00Z"
        onPrint={vi.fn()}
      />,
    );
    expect(html).toContain('data-testid="note-print-dialog"');
    expect(html).toContain('data-testid="note-print-sheet"');
    expect(html).toContain('note-print-sheet');
    expect(html).toContain('data-testid="note-print-trigger"');
    expect(html).toContain('Báo cáo tuần 49');
    expect(html).toContain('Riêng tư');
    expect(html).toContain('#tuan-49');
    expect(html).toContain('Wave 16A');
  });

  it('renders untitled and empty body fallbacks cleanly', () => {
    const html = renderWithProviders(
      'en',
      <NotePrintDialog
        open
        onOpenChange={vi.fn()}
        title=""
        body=""
        visibility="org"
        tags={[]}
        updatedAt="2026-12-10T08:30:00Z"
      />,
    );
    expect(html).toContain('Untitled note');
    expect(html).toContain('Shared');
    expect(html).toContain('data-testid="note-print-body"');
  });
});

describe('NoteShareCommsDialog & ADR-0037 privacy guard (#7874)', () => {
  const privateProject = {
    id: '11111111-1111-4111-8111-111111111111',
    name: 'Ludy Private Pilot',
    visibility: 'private' as const,
  };
  const orgProject = {
    id: '44444444-4444-4444-8444-444444444444',
    name: 'Ludy Org Workspace',
    visibility: 'org' as const,
  };
  const sampleChannels = [
    {
      id: '22222222-2222-4222-8222-222222222222',
      name: 'Thảo luận chung',
      slug: 'chung',
      isDefault: true,
      archivedAt: null,
    },
  ];
  const sampleThreads = [
    {
      id: '33333333-3333-4333-8333-333333333333',
      title: 'Cập nhật tiến độ',
      channelId: '22222222-2222-4222-8222-222222222222',
    },
  ];

  it('renders ADR-0037 private warning banner and disables submit attribute by default for private notes', () => {
    const html = renderWithProviders(
      'vi',
      <NoteShareCommsDialog
        open
        onOpenChange={vi.fn()}
        slug="demo"
        noteVisibility="private"
        initialTitle="Ghi chú mật"
        initialExcerpt="Đoạn trích cần chia sẻ"
        fromSelection
        projectsOverride={[privateProject]}
        channelsOverride={sampleChannels}
        threadsOverride={sampleThreads}
      />,
    );
    expect(html).toContain('data-testid="note-share-comms-dialog"');
    expect(html).toContain('data-testid="note-share-comms-private-warning"');
    expect(html).toContain('data-testid="note-share-comms-private-checkbox"');
    expect(html).toContain('thành viên dự án');
    const submitMatch = html.match(/<button[^>]*data-testid="note-share-comms-submit"[^>]*>/);
    expect(submitMatch).not.toBeNull();
    expect(DISABLED_ATTR_RE.test(submitMatch![0])).toBe(true);
  });

  it('warns about organization-wide audience when selected project has org visibility', () => {
    const html = renderWithProviders(
      'vi',
      <NoteShareCommsDialog
        open
        onOpenChange={vi.fn()}
        slug="demo"
        noteVisibility="private"
        initialTitle="Ghi chú mật"
        initialExcerpt="Đoạn trích cần chia sẻ"
        projectsOverride={[orgProject]}
        channelsOverride={[]}
      />,
    );
    expect(html).toContain('toàn tổ chức');
    expect(html).toContain('data-testid="note-share-comms-default-channel"');
  });

  it('omits private warning and enables submit attribute when note is already org-shared', () => {
    const html = renderWithProviders(
      'vi',
      <NoteShareCommsDialog
        open
        onOpenChange={vi.fn()}
        slug="demo"
        noteVisibility="org"
        initialTitle="Ghi chú chung"
        initialExcerpt="Nội dung dùng chung"
        projectsOverride={[privateProject]}
        channelsOverride={sampleChannels}
        threadsOverride={sampleThreads}
      />,
    );
    expect(html).not.toContain('data-testid="note-share-comms-private-warning"');
    expect(html).not.toContain('data-testid="note-share-comms-private-checkbox"');
    const submitMatch = html.match(/<button[^>]*data-testid="note-share-comms-submit"[^>]*>/);
    expect(submitMatch).not.toBeNull();
    expect(DISABLED_ATTR_RE.test(submitMatch![0])).toBe(false);
  });

  it('enforces ADR-0037 confirmation, default-channel creation, mode requirements, and length bounds', () => {
    const base = {
      isPrivate: true,
      privateConfirmed: false,
      projectId: privateProject.id,
      mode: 'new_thread' as const,
      channelId: sampleChannels[0]!.id,
      channelsReady: true,
      threadId: sampleThreads[0]!.id,
      title: 'Thread title',
      body: 'Excerpt body',
      pending: false,
    };

    // Private without confirmation is blocked.
    expect(canSubmitNoteShareComms(base)).toBe(false);
    // Private with confirmation is allowed.
    expect(canSubmitNoteShareComms({ ...base, privateConfirmed: true })).toBe(true);
    // New project with 0 channels yet (channelId === '') is allowed once channelsReady is true (server auto-creates #chung).
    expect(canSubmitNoteShareComms({ ...base, privateConfirmed: true, channelId: '', channelsReady: true })).toBe(true);
    // While channels are still loading or errored (channelsReady === false), new_thread submit is disabled.
    expect(canSubmitNoteShareComms({ ...base, privateConfirmed: true, channelId: '', channelsReady: false })).toBe(false);
    // New thread requires title <= 200 chars.
    expect(canSubmitNoteShareComms({ ...base, privateConfirmed: true, title: '' })).toBe(false);
    expect(
      canSubmitNoteShareComms({ ...base, privateConfirmed: true, title: 'x'.repeat(NOTE_COMMS_TITLE_MAX + 1) }),
    ).toBe(false);
    // Body must be non-empty and <= 10,000 chars.
    expect(canSubmitNoteShareComms({ ...base, privateConfirmed: true, body: '   ' })).toBe(false);
    expect(
      canSubmitNoteShareComms({ ...base, privateConfirmed: true, body: 'y'.repeat(NOTE_COMMS_BODY_MAX + 1) }),
    ).toBe(false);
    // Reply mode requires threadId (title is not required).
    expect(
      canSubmitNoteShareComms({ ...base, privateConfirmed: true, mode: 'reply', title: '', threadId: '' }),
    ).toBe(false);
    expect(
      canSubmitNoteShareComms({
        ...base,
        privateConfirmed: true,
        mode: 'reply',
        title: '',
        threadId: sampleThreads[0]!.id,
      }),
    ).toBe(true);
    // Pending disables submission.
    expect(canSubmitNoteShareComms({ ...base, privateConfirmed: true, pending: true })).toBe(false);
  });

  it('clamps title and body safely to contract maximums without embedding private IDs', () => {
    const longTitle = `  ${'A'.repeat(250)}  `;
    const longBody = `  ${'B'.repeat(10500)}  `;
    expect(clampCommsTitle(longTitle).length).toBe(NOTE_COMMS_TITLE_MAX);
    expect(clampCommsBody(longBody).length).toBe(NOTE_COMMS_BODY_MAX);
    const body = clampCommsBody('Quyết định: dùng quy trình mới');
    expect(body).not.toContain('?note=');
  });

  it('maintains exact EN/VI key parity for Wave 16A Slice 3 i18n keys', () => {
    expect(Object.keys(viMessages.notes.exportActions).sort()).toEqual(Object.keys(en.notes.exportActions).sort());
    expect(Object.keys(viMessages.notes.printDialog).sort()).toEqual(Object.keys(en.notes.printDialog).sort());
    expect(Object.keys(viMessages.notes.shareComms).sort()).toEqual(Object.keys(en.notes.shareComms).sort());
  });
});
