// SPDX-License-Identifier: AGPL-3.0-only
// Wave 19B Slice 5 (#8782, Epic #8774): unit & SSR tests for NoteWikiAuditDialog,
// severity grouping, human-confirmed to-do payload builder, stale request token guard,
// AI-off deterministic vs AI-used badges, and EN/VI i18n parity.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_TIME_ZONE,
  TODO_TITLE_MAX,
  type NoteWikiAuditFinding,
  type NoteWikiAuditResult,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';

vi.mock('../src/lib/api.ts', () => ({
  clientForOrg: () => ({
    notes: {
      auditWiki: vi.fn(),
      todos: {
        create: vi.fn(),
      },
    },
  }),
  errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
}));

vi.mock('@ludy/ui/components/dialog', () => ({
  Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) => (open ? <>{children}</> : null),
  DialogContent: ({
    children,
    closeLabel: _c,
    ...rest
  }: { children?: ReactNode; closeLabel?: string } & Record<string, unknown>) => (
    <div {...rest}>{children}</div>
  ),
  DialogDescription: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => (
    <p {...rest}>{children}</p>
  ),
  DialogFooter: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => (
    <div {...rest}>{children}</div>
  ),
  DialogHeader: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => (
    <div {...rest}>{children}</div>
  ),
  DialogTitle: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => (
    <h2 {...rest}>{children}</h2>
  ),
}));

const {
  NoteWikiAuditDialog,
  buildWikiAuditTodoPayload,
  groupWikiAuditFindingsBySeverity,
  isCurrentWikiAuditRequest,
} = await import('../src/components/notes/note-wiki-audit-dialog.tsx');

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

const FINDING_HIGH: NoteWikiAuditFinding = {
  id: 'det:overdue_review:11111111-1111-4111-8111-111111111111',
  kind: 'overdue_review',
  severity: 'high',
  title: 'SOP quá hạn rà soát: Hoàn tiền khách hàng',
  detail: 'Quy trình đã quá hạn rà soát từ 2025-01-01.',
  noteIds: ['11111111-1111-4111-8111-111111111111'],
  noteTitles: ['Hoàn tiền khách hàng'],
  suggestedAction: 'schedule_review',
  suggestedTodoTitle: 'Rà soát SOP quá hạn: Hoàn tiền khách hàng',
};

const FINDING_MEDIUM: NoteWikiAuditFinding = {
  id: 'det:broken_wikilink:22222222-2222-4222-8222-222222222222',
  kind: 'broken_wikilink',
  severity: 'medium',
  title: 'Liên kết [[Wiki]] hỏng trong: Sổ tay CSKH',
  detail: 'Chứa liên kết chưa khớp tài liệu dùng chung nào: [[Biểu mẫu cũ]].',
  noteIds: ['22222222-2222-4222-8222-222222222222'],
  noteTitles: ['Sổ tay CSKH'],
  suggestedAction: 'open_note',
};

const FINDING_LOW: NoteWikiAuditFinding = {
  id: 'det:missing_structure:33333333-3333-4333-8333-333333333333',
  kind: 'missing_structure',
  severity: 'low',
  title: 'SOP thiếu lịch rà soát: Quy trình nhập kho',
  detail: 'Chưa đặt ngày đến hạn rà soát.',
  noteIds: ['33333333-3333-4333-8333-333333333333'],
  noteTitles: ['Quy trình nhập kho'],
  suggestedAction: 'open_note',
};

describe('NoteWikiAuditDialog & pure audit UI helpers (#8782)', () => {
  it('guards against stale request tokens on org switch or reopen', () => {
    const active = { slug: 'org-a', seq: 3 };
    expect(isCurrentWikiAuditRequest({ slug: 'org-a', seq: 3 }, active)).toBe(true);
    expect(isCurrentWikiAuditRequest({ slug: 'org-b', seq: 3 }, active)).toBe(false);
    expect(isCurrentWikiAuditRequest({ slug: 'org-a', seq: 2 }, active)).toBe(false);
  });

  it('groups findings strictly in High -> Medium -> Low order and omits empty groups', () => {
    const groups = groupWikiAuditFindingsBySeverity([FINDING_LOW, FINDING_HIGH, FINDING_MEDIUM]);
    expect(groups.map((g) => g.severity)).toEqual(['high', 'medium', 'low']);
    expect(groups[0]?.findings).toEqual([FINDING_HIGH]);

    const onlyHigh = groupWikiAuditFindingsBySeverity([FINDING_HIGH]);
    expect(onlyHigh.map((g) => g.severity)).toEqual(['high']);
  });

  it('builds bounded review to-do payload with sourceNoteId and priority', () => {
    const highTodo = buildWikiAuditTodoPayload(FINDING_HIGH, 'vi');
    expect(highTodo.title).toBe('Rà soát SOP quá hạn: Hoàn tiền khách hàng');
    expect(highTodo.priority).toBe(2);
    expect(highTodo.sourceNoteId).toBe(FINDING_HIGH.noteIds[0]);
    expect(highTodo.details).toContain('Hoàn tiền khách hàng');

    const medTodo = buildWikiAuditTodoPayload(FINDING_MEDIUM, 'en');
    expect(medTodo.title).toContain('Review Wiki/SOP:');
    expect(medTodo.title.length).toBeLessThanOrEqual(TODO_TITLE_MAX);
    expect(medTodo.priority).toBe(3);
  });

  it('renders deterministic AI-off badge, severity groups, clickable note links, and human action buttons in VI & EN', () => {
    const offResult: NoteWikiAuditResult = {
      ai: 'off',
      scannedCount: 4,
      summary: 'Đã rà soát 4 tài liệu dùng chung và phát hiện 2 mục cần chú ý.',
      findings: [FINDING_HIGH, FINDING_MEDIUM],
      tainted: true,
    };

    const viHtml = renderWithProviders(
      'vi',
      <NoteWikiAuditDialog
        slug="acme"
        open
        onOpenChange={() => undefined}
        onOpenNote={() => undefined}
        initialResult={offResult}
      />,
    );
    expect(viHtml).toContain('Chế độ tự động (không cần AI)');
    expect(viHtml).toContain('Đã quét 4 tài liệu');
    expect(viHtml).toContain('note-wiki-audit-group-high');
    expect(viHtml).toContain('note-wiki-audit-group-medium');
    expect(viHtml).toContain('Mở tài liệu');
    expect(viHtml).toContain('Tạo việc rà soát');

    const enHealthyHtml = renderWithProviders(
      'en',
      <NoteWikiAuditDialog
        slug="acme"
        open
        onOpenChange={() => undefined}
        onOpenNote={() => undefined}
        initialResult={{
          ai: 'used',
          scannedCount: 3,
          summary: 'All shared Wiki pages and SOPs are up to date.',
          findings: [],
          tainted: true,
        }}
      />,
    );
    expect(enHealthyHtml).toContain('Vy AI');
    expect(enHealthyHtml).toContain('Scanned 3 docs');
    expect(enHealthyHtml).toContain('note-wiki-audit-empty');
  });

  it('keeps EN and VI i18n keys under notes.wikiAudit in exact parity', () => {
    const collectKeys = (obj: Record<string, unknown>, prefix = ''): string[] => {
      const out: string[] = [];
      for (const [k, v] of Object.entries(obj)) {
        const path = prefix ? `${prefix}.${k}` : k;
        if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
          out.push(...collectKeys(v as Record<string, unknown>, path));
        } else {
          out.push(path);
        }
      }
      return out.sort();
    };
    expect(collectKeys(en.notes.wikiAudit)).toEqual(collectKeys(viMessages.notes.wikiAudit));
  });
});
