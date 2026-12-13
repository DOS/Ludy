// SPDX-License-Identifier: AGPL-3.0-only
// Wave 17A Slice 3 (#8345, Refs #8337): unit & SSR tests for NoteKnowledgeQaPanel,
// AI-off deterministic fallback badge, clickable citations, Cmd+K palette entry, ?askVy=1 parsing,
// and EN/VI i18n parity.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_TIME_ZONE, type NoteKnowledgeCitation, type NoteKnowledgeQaResult } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { parseNotesSearch } from '../src/lib/notes.ts';
import { buildQuickActionEntries } from '../src/lib/palette-entries.ts';

vi.mock('../src/lib/api.ts', () => ({
  clientForOrg: () => ({
    notes: {
      knowledgeQa: vi.fn(),
    },
  }),
  errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
}));

vi.mock('@ludy/ui/components/dialog', () => ({
  Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) => (open ? <>{children}</> : null),
  DialogClose: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => (
    <button type="button" {...rest}>
      {children}
    </button>
  ),
  DialogContent: ({
    children,
    closeLabel: _c,
    initialFocus: _f,
    ...rest
  }: { children?: ReactNode; closeLabel?: string; initialFocus?: unknown } & Record<string, unknown>) => (
    <div {...rest}>{children}</div>
  ),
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

const { NoteKnowledgeQaPanel, canSubmitKnowledgeQa } = await import(
  '../src/components/notes/note-knowledge-qa-panel.tsx'
);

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

const SAMPLE_CITATIONS: NoteKnowledgeCitation[] = [
  {
    noteId: '11111111-1111-4111-8111-111111111111',
    title: 'Chính sách hoàn tiền',
    visibility: 'org',
    editableByOrg: true,
    revision: 1,
    updatedAt: '2026-12-10T09:00:00Z',
    excerpt: 'Hoàn tiền trong 7 ngày khi sản phẩm có lỗi kỹ thuật.',
  },
  {
    noteId: '22222222-2222-4222-8222-222222222222',
    title: 'Ghi chú riêng dự án A',
    visibility: 'private',
    editableByOrg: false,
    revision: 2,
    updatedAt: '2026-12-11T10:00:00Z',
    excerpt: 'Lịch chốt báo giá đợt 2 là thứ 6.',
  },
];

describe('NoteKnowledgeQaPanel (#8345)', () => {
  it('validates question length bounds cleanly in canSubmitKnowledgeQa', () => {
    expect(canSubmitKnowledgeQa('', false)).toBe(false);
    expect(canSubmitKnowledgeQa('a', false)).toBe(false);
    expect(canSubmitKnowledgeQa('  ab  ', false)).toBe(true);
    expect(canSubmitKnowledgeQa('Chính sách hoàn tiền?', true)).toBe(false);
    expect(canSubmitKnowledgeQa('x'.repeat(401), false)).toBe(false);
  });

  it('renders Q&A modal with SME example prompts, AI-off keyword fallback badge, and clickable citation chips', () => {
    const offResult: NoteKnowledgeQaResult = {
      ai: 'off',
      answer: 'Tìm thấy 2 ghi chú liên quan đến câu hỏi của bạn:\n- Chính sách hoàn tiền: Hoàn tiền trong 7 ngày.',
      citations: SAMPLE_CITATIONS,
      matchedCount: 2,
      tainted: false,
    };

    const html = renderWithProviders(
      'vi',
      <NoteKnowledgeQaPanel
        slug="hoa-sen"
        open
        onOpenChange={vi.fn()}
        onSelectCitation={vi.fn()}
        initialQuestion="Chính sách hoàn tiền?"
        initialResult={offResult}
      />,
    );

    expect(html).toContain('data-testid="note-knowledge-qa-dialog"');
    expect(html).toContain('Hỏi Vy trong Ghi chú');
    expect(html).toContain('data-testid="note-knowledge-qa-examples"');
    expect(html).toContain('data-testid="note-knowledge-qa-mode-badge"');
    expect(html).toContain(viMessages.notes.knowledgeQa.modeKeyword);
    expect(html).toContain(viMessages.notes.knowledgeQa.modeHintOff);
    expect(html).toContain('data-testid="note-knowledge-qa-citation-11111111-1111-4111-8111-111111111111"');
    expect(html).toContain('data-testid="note-knowledge-qa-citation-22222222-2222-4222-8222-222222222222"');
    expect(html).toContain('Wiki nhóm');
    expect(html).toContain('Riêng tư');
  });

  it('renders Vy AI badge without fallback hint when ai === "used"', () => {
    const aiResult: NoteKnowledgeQaResult = {
      ai: 'used',
      answer: 'Khách hàng được hoàn tiền trong vòng 7 ngày nếu sản phẩm có lỗi kỹ thuật.',
      citations: [SAMPLE_CITATIONS[0]!],
      matchedCount: 1,
      tainted: true,
    };

    const html = renderWithProviders(
      'vi',
      <NoteKnowledgeQaPanel
        slug="hoa-sen"
        open
        onOpenChange={vi.fn()}
        onSelectCitation={vi.fn()}
        initialQuestion="Hoàn tiền bao lâu?"
        initialResult={aiResult}
      />,
    );

    expect(html).toContain(viMessages.notes.knowledgeQa.modeAi);
    expect(html).not.toContain('data-testid="note-knowledge-qa-mode-hint"');
    expect(html).toContain('Hoàn tiền trong 7 ngày');
  });

  it('renders deterministic no-matches badge instead of Vy AI when ai === "no_matches"', () => {
    const emptyResult: NoteKnowledgeQaResult = {
      ai: 'no_matches',
      answer: 'Không tìm thấy ghi chú phù hợp trong ghi chú riêng của bạn hoặc ghi chú dùng chung của tổ chức.',
      citations: [],
      matchedCount: 0,
      tainted: false,
    };

    const html = renderWithProviders(
      'vi',
      <NoteKnowledgeQaPanel
        slug="hoa-sen"
        open
        onOpenChange={vi.fn()}
        onSelectCitation={vi.fn()}
        initialQuestion="từ khóa không tồn tại"
        initialResult={emptyResult}
      />,
    );

    expect(html).toContain(viMessages.notes.knowledgeQa.modeNoMatches);
    expect(html).not.toContain(`>${viMessages.notes.knowledgeQa.modeAi}<`);
    expect(html).not.toContain('data-testid="note-knowledge-qa-mode-hint"');
  });
});

describe('Cmd+K Ask Vy in Notes & URL param parsing (#8345)', () => {
  it('parses ?askVy=1 in parseNotesSearch and ignores other values', () => {
    expect(parseNotesSearch({ askVy: '1' })).toEqual({ askVy: '1' });
    expect(parseNotesSearch({ askVy: '0' })).toEqual({});
    expect(parseNotesSearch({ list: 'shared', askVy: '1' })).toEqual({ list: 'shared', askVy: '1' });
  });

  it('wires "Hỏi Vy trong Ghi chú" into buildQuickActionEntries only when Notes is enabled', () => {
    const called: string[] = [];
    const baseStrings = {
      newTask: viMessages.palette.newTask,
      quickCapturePalette: viMessages.myWork.quickCapturePalette,
      tasksLabel: viMessages.nav.tasks,
      askNotesVy: viMessages.palette.askNotesVy,
      askNotesVyDetail: viMessages.palette.askNotesVyDetail,
      switchThemeAction: viMessages.palette.switchThemeAction,
      switchOrgAction: viMessages.palette.switchOrgAction,
      currentChoice: viMessages.palette.currentChoice,
      switchOrg: (name: string) => name,
      switchLocale: (name: string) => name,
      allClients: viMessages.nav.allClients,
      addOrg: viMessages.nav.addOrg,
      themeName: () => 'Sáng',
      signOut: viMessages.common.signOut,
    };

    const enabled = buildQuickActionEntries({
      slug: 'hoa-sen',
      orgs: [{ orgId: '1', slug: 'hoa-sen', name: 'Hoa Sen' }],
      currentOrgName: 'Hoa Sen',
      locale: 'vi',
      theme: 'light',
      canQuickCapture: false,
      canCreateTeamTask: false,
      canAskNotesVy: true,
      strings: baseStrings,
      onQuickCapture: vi.fn(),
      onNewTeamTask: vi.fn(),
      onAskNotesVy: () => called.push('askNotesVy'),
      onSwitchOrg: vi.fn(),
      onOpenClients: vi.fn(),
      onAddOrg: vi.fn(),
      onSetLocale: vi.fn(),
      onSetTheme: vi.fn(),
      onSignOut: vi.fn(),
    });

    const entry = enabled.find((e) => e.id === 'action:notes-ask-vy');
    expect(entry).toBeDefined();
    expect(entry?.label).toBe('Hỏi Vy trong Ghi chú');
    entry?.run();
    expect(called).toEqual(['askNotesVy']);

    const disabled = buildQuickActionEntries({
      slug: 'hoa-sen',
      orgs: [{ orgId: '1', slug: 'hoa-sen', name: 'Hoa Sen' }],
      currentOrgName: 'Hoa Sen',
      locale: 'vi',
      theme: 'light',
      canQuickCapture: false,
      canCreateTeamTask: false,
      canAskNotesVy: false,
      strings: baseStrings,
      onQuickCapture: vi.fn(),
      onNewTeamTask: vi.fn(),
      onAskNotesVy: vi.fn(),
      onSwitchOrg: vi.fn(),
      onOpenClients: vi.fn(),
      onAddOrg: vi.fn(),
      onSetLocale: vi.fn(),
      onSetTheme: vi.fn(),
      onSignOut: vi.fn(),
    });
    expect(disabled.find((e) => e.id === 'action:notes-ask-vy')).toBeUndefined();
  });

  it('maintains EN/VI i18n parity for notes.knowledgeQa, palette.askNotesVy*, and commands.notes.vy.knowledge_search', () => {
    expect(Object.keys(viMessages.notes.knowledgeQa).sort()).toEqual(Object.keys(en.notes.knowledgeQa).sort());
    expect(Object.keys(viMessages.notes.knowledgeQa.examples).sort()).toEqual(
      Object.keys(en.notes.knowledgeQa.examples).sort(),
    );
    expect(viMessages.palette.askNotesVy).toBeTruthy();
    expect(en.palette.askNotesVy).toBeTruthy();
    expect(viMessages.palette.askNotesVyDetail).toBeTruthy();
    expect(en.palette.askNotesVyDetail).toBeTruthy();
    expect(viMessages.commands.notes.vy.knowledge_search).toBeTruthy();
    expect(en.commands.notes.vy.knowledge_search).toBeTruthy();
  });
});
