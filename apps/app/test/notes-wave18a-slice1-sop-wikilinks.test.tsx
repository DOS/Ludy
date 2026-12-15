// SPDX-License-Identifier: AGPL-3.0-only
// Wave 18A Slice 1 (Refs #8532, Refs #8531): unit, SSR, and i18n parity tests for SOP lifecycle controls,
// Auto-ToC heading extraction, Markdown heading anchors, sidebar SOP URL search parsing, and EN/VI parity.
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_TIME_ZONE, type NoteSummary } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { Markdown } from '../src/lib/markdown.tsx';
import { addDaysIsoDate, extractMarkdownHeadings } from '../src/lib/note-toc.ts';
import { parseNotesSearch } from '../src/lib/notes.ts';

vi.mock('../src/lib/api.ts', () => ({
  errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error ?? '')),
}));

vi.mock('@ludy/ui/components/popover', async () => {
  const { cloneElement, createContext, isValidElement, useContext, useState } = await import('react');
  const PopoverCtx = createContext<{ open: boolean; setOpen: (v: boolean) => void }>({ open: false, setOpen: () => undefined });
  return {
    Popover: ({
      open: controlledOpen,
      onOpenChange,
      defaultOpen = false,
      children,
    }: {
      open?: boolean;
      onOpenChange?: (next: boolean) => void;
      defaultOpen?: boolean;
      children?: ReactNode;
    }) => {
      const [internalOpen, setInternalOpen] = useState(defaultOpen);
      const open = controlledOpen ?? internalOpen;
      const setOpen = (next: boolean) => {
        if (controlledOpen === undefined) setInternalOpen(next);
        onOpenChange?.(next);
      };
      return <PopoverCtx.Provider value={{ open, setOpen }}>{children}</PopoverCtx.Provider>;
    },
    PopoverTrigger: ({ render, children, ...rest }: { render?: ReactNode; children?: ReactNode } & Record<string, unknown>) => {
      const ctx = useContext(PopoverCtx);
      const onClick = () => ctx.setOpen(!ctx.open);
      if (isValidElement(render)) {
        const rProps = render.props as Record<string, unknown>;
        return cloneElement(
          render as React.ReactElement<Record<string, unknown>>,
          { ...rest, onClick },
          children ?? (rProps.children as ReactNode),
        );
      }
      return (
        <button type="button" onClick={onClick} {...rest}>
          {children}
        </button>
      );
    },
    PopoverContent: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => {
      const ctx = useContext(PopoverCtx);
      return ctx.open ? <div {...rest}>{children}</div> : null;
    },
    PopoverTitle: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => <div {...rest}>{children}</div>,
  };
});

const { NoteSopBadge, NoteSopControlBar } = await import('../src/components/notes/note-sop-controls.tsx');
const { NoteTocPanel } = await import('../src/components/notes/note-toc-panel.tsx');

function renderWithIntl(locale: 'vi' | 'en', node: ReactNode): string {
  return renderToStaticMarkup(
    <IntlProvider locale={locale} timeZone={DEFAULT_TIME_ZONE} messages={catalog(locale)}>
      {node}
    </IntlProvider>,
  );
}

function makeNote(overrides: Partial<NoteSummary> = {}): NoteSummary {
  return {
    id: 'n-1',
    authorUserId: 'u-1',
    mine: true,
    notebookId: null,
    sourceMeetingId: null,
    sourceKind: null,
    visibility: 'org',
    editableByOrg: false,
    parentNoteId: null,
    lastEditedBy: null,
    lastEditedByName: null,
    docKind: 'note',
    sopStatus: null,
    reviewDueOn: null,
    verifiedBy: null,
    verifiedByName: null,
    verifiedAt: null,
    reviewOverdue: false,
    title: 'Quy trình bán hàng',
    tags: [],
    pinned: false,
    tainted: false,
    revision: 1,
    createdAt: '2026-12-10T08:00:00Z',
    updatedAt: '2026-12-10T09:00:00Z',
    archivedAt: null,
    deletedAt: null,
    ...overrides,
  };
}

describe('extractMarkdownHeadings & addDaysIsoDate (#8532)', () => {
  it('extracts H1-H3 headings, strips inline markdown, and skips fenced code blocks', () => {
    const body = [
      '# Tổng quan **SOP**',
      'Đoạn mở đầu.',
      '```bash',
      '# Đây là comment trong code block',
      '## Cũng bị bỏ qua',
      '```',
      '## Bước 1: Kiểm tra [[Đơn hàng]]',
      '### Chi tiết `SKU`',
      '#### H4 không nằm trong mục lục',
    ].join('\n');

    const headings = extractMarkdownHeadings(body, 'toc-n1');
    expect(headings).toEqual([
      { id: 'toc-n1-0', index: 0, level: 1, text: 'Tổng quan SOP', lineIndex: 0, charOffset: 0 },
      expect.objectContaining({ id: 'toc-n1-1', index: 1, level: 2, text: 'Bước 1: Kiểm tra Đơn hàng', lineIndex: 6 }),
      expect.objectContaining({ id: 'toc-n1-2', index: 2, level: 3, text: 'Chi tiết SKU', lineIndex: 7 }),
    ]);
  });

  it('adds 90, 180, and 365 days accurately across year boundaries', () => {
    expect(addDaysIsoDate('2026-12-13', 90)).toBe('2027-03-13');
    expect(addDaysIsoDate('2026-12-13', 180)).toBe('2027-06-11');
    expect(addDaysIsoDate('2026-12-13', 365)).toBe('2027-12-13');
  });

  it('parses ?sop=sop and ?sop=review_due safely in parseNotesSearch', () => {
    expect(parseNotesSearch({ list: 'shared', sop: 'sop' })).toEqual({ list: 'shared', sop: 'sop' });
    expect(parseNotesSearch({ list: 'shared', sop: 'review_due' })).toEqual({ list: 'shared', sop: 'review_due' });
    expect(parseNotesSearch({ list: 'shared', sop: 'invalid' })).toEqual({ list: 'shared' });
  });
});

describe('NoteSopBadge & NoteSopControlBar SSR (#8532, #9020)', () => {
  it('hides SOP chrome completely on regular notes so personal notes stay distraction-free', () => {
    const note = makeNote({ docKind: 'note' });
    expect(renderWithIntl('vi', <NoteSopBadge note={note} />)).toBe('');

    const managerNonSop = renderWithIntl(
      'vi',
      <NoteSopControlBar
        note={note}
        canManageSop
        pending={false}
        disabled={false}
        todayIso="2026-12-13"
        onUpdateSop={vi.fn()}
      />,
    );
    expect(managerNonSop).toBe('');

    const hiddenForMember = renderWithIntl(
      'vi',
      <NoteSopControlBar
        note={note}
        canManageSop={false}
        pending={false}
        disabled={false}
        todayIso="2026-12-13"
        onUpdateSop={vi.fn()}
      />,
    );
    expect(hiddenForMember).toBe('');
  });

  it('renders slim SOP strip by default and reveals lifecycle presets, verify, and demote inside Manage popover', () => {
    const overdueSop = makeNote({
      docKind: 'sop',
      sopStatus: 'active',
      reviewDueOn: '2026-11-01',
      verifiedBy: 'u-owner',
      verifiedByName: 'Chị Lan',
      verifiedAt: '2026-08-01T08:00:00Z',
      reviewOverdue: true,
    });

    const slimViHtml = renderWithIntl(
      'vi',
      <NoteSopControlBar
        note={overdueSop}
        canManageSop
        pending={false}
        disabled={false}
        todayIso="2026-12-13"
        onUpdateSop={vi.fn()}
      />,
    );
    expect(slimViHtml).toContain('data-testid="note-sop-control-bar"');
    expect(slimViHtml).toContain('data-sop-state="review_due"');
    expect(slimViHtml).toContain('Quá hạn rà soát');
    expect(slimViHtml).toContain('Chị Lan');
    expect(slimViHtml).toContain('data-testid="note-sop-manage-trigger"');
    expect(slimViHtml).not.toContain('data-testid="note-sop-cycle-90"');

    const manageOpenHtml = renderWithIntl(
      'vi',
      <NoteSopControlBar
        note={overdueSop}
        canManageSop
        pending={false}
        disabled={false}
        todayIso="2026-12-13"
        onUpdateSop={vi.fn()}
        defaultManageOpen
      />,
    );
    expect(manageOpenHtml).toContain('data-testid="note-sop-manage-popover"');
    expect(manageOpenHtml).toContain('data-testid="note-sop-verify-btn"');
    expect(manageOpenHtml).toContain('Xác nhận hiệu lực');
    expect(manageOpenHtml).toContain('data-testid="note-sop-cycle-90"');
    expect(manageOpenHtml).toContain('data-testid="note-sop-cycle-180"');
    expect(manageOpenHtml).toContain('data-testid="note-sop-cycle-365"');
    expect(manageOpenHtml).toContain('data-testid="note-sop-review-date-input"');
    expect(manageOpenHtml).toContain('data-testid="note-sop-demote-btn"');

    const enReadOnly = renderWithIntl(
      'en',
      <NoteSopControlBar
        note={{ ...overdueSop, reviewOverdue: false, reviewDueOn: '2027-06-01' }}
        canManageSop={false}
        pending={false}
        disabled={false}
        todayIso="2026-12-13"
        onUpdateSop={vi.fn()}
      />,
    );
    expect(enReadOnly).toContain('SOP · Active');
    expect(enReadOnly).toContain('Chị Lan');
    expect(enReadOnly).not.toContain('data-testid="note-sop-manage-trigger"');
    expect(enReadOnly).not.toContain('data-testid="note-sop-verify-btn"');
    expect(enReadOnly).not.toContain('data-testid="note-sop-status-select"');
  });
});

describe('NoteTocPanel & Markdown heading anchors SSR (#8532)', () => {
  it('renders empty state when no headings exist and clickable indented items when headings exist', () => {
    const emptyHtml = renderWithIntl('vi', <NoteTocPanel body="Chỉ có đoạn văn thường." />);
    expect(emptyHtml).toContain('data-testid="note-toc"');
    expect(emptyHtml).toContain('Thêm tiêu đề (#, ##, ###)');
    expect(emptyHtml).not.toContain('data-testid="note-toc-item"');

    const body = '# Mục 1\n## Mục 1.1\n### Chi tiết';
    const tocHtml = renderWithIntl('vi', <NoteTocPanel body={body} headingIdPrefix="note-heading-n1" />);
    expect(tocHtml).toContain('Mục lục tự động (3)');
    expect(tocHtml).toContain('data-heading-level="1"');
    expect(tocHtml).toContain('data-heading-level="2"');
    expect(tocHtml).toContain('data-heading-level="3"');

    const mdHtml = renderWithIntl('vi', <Markdown text={body} headingIdPrefix="note-heading-n1" />);
    expect(mdHtml).toContain('id="note-heading-n1-0"');
    expect(mdHtml).toContain('id="note-heading-n1-1"');
    expect(mdHtml).toContain('id="note-heading-n1-2"');
  });
});

describe('Wave 18A Slice 1 EN/VI i18n parity (#8532)', () => {
  it('keeps identical key sets for notes.sop, notes.toc, notes.backlinks, and commands.notes.note', () => {
    const flatten = (obj: Record<string, unknown>, prefix = ''): string[] =>
      Object.entries(obj)
        .flatMap(([k, v]) => {
          const next = prefix ? `${prefix}.${k}` : k;
          return v && typeof v === 'object' && !Array.isArray(v)
            ? flatten(v as Record<string, unknown>, next)
            : [next];
        })
        .sort();

    expect(flatten(viMessages.notes.sop as unknown as Record<string, unknown>)).toEqual(
      flatten(en.notes.sop as unknown as Record<string, unknown>),
    );
    expect(flatten(viMessages.notes.toc as unknown as Record<string, unknown>)).toEqual(
      flatten(en.notes.toc as unknown as Record<string, unknown>),
    );
    expect(flatten(viMessages.notes.backlinks as unknown as Record<string, unknown>)).toEqual(
      flatten(en.notes.backlinks as unknown as Record<string, unknown>),
    );
    expect(flatten(viMessages.commands.notes.note as unknown as Record<string, unknown>)).toEqual(
      flatten(en.commands.notes.note as unknown as Record<string, unknown>),
    );
  });
});
