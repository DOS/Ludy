// SPDX-License-Identifier: AGPL-3.0-only
// Wave 19B Slice 3 (Refs #8780, Refs #8774): unit, SSR, CSV security, and EN/VI i18n parity tests
// for Wiki & SOP Governance Table View helpers and UI.
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_TIME_ZONE, type NoteSummary } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import {
  CSV_UTF8_BOM,
  buildGovernanceCsv,
  buildGovernanceParentPath,
  buildGovernanceRows,
  canAddGovernanceSubpage,
  canManageGovernanceSop,
  computeGovernanceStats,
  countSubpages,
  escapeCsvCell,
  filterAndSortGovernanceNotes,
  governanceCsvFilename,
  type NoteAckSummary,
} from '../src/lib/note-governance.ts';
import { parseNotesSearch } from '../src/lib/notes.ts';

vi.mock('../src/lib/api.ts', () => ({
  clientForOrg: vi.fn(),
  orpc: {},
  errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error ?? '')),
}));

vi.mock('../src/components/notes-panel.tsx', () => ({
  refreshNotes: vi.fn(),
}));

const { NoteGovernanceTable } = await import('../src/components/notes/note-governance-table.tsx');

function renderWithIntl(locale: 'vi' | 'en', node: ReactNode): string {
  return renderToStaticMarkup(
    <IntlProvider locale={locale} timeZone={DEFAULT_TIME_ZONE} messages={catalog(locale)}>
      {node}
    </IntlProvider>,
  );
}

function makeNote(overrides: Partial<NoteSummary> = {}): NoteSummary {
  return {
    id: '00000000-0000-4000-8000-000000000001',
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
    title: 'Ghi chú thường',
    tags: [],
    pinned: false,
    tainted: false,
    revision: 1,
    createdAt: '2026-12-01T08:00:00Z',
    updatedAt: '2026-12-10T09:00:00Z',
    archivedAt: null,
    deletedAt: null,
    ...overrides,
  };
}

describe('computeGovernanceStats (#8780)', () => {
  it('aggregates SOP statuses, overdue reviews, and team Wiki count while excluding trashed notes', () => {
    const notes: NoteSummary[] = [
      makeNote({
        id: 'sop-overdue',
        docKind: 'sop',
        sopStatus: 'active',
        reviewDueOn: '2026-11-01',
        reviewOverdue: true,
        editableByOrg: true,
      }),
      makeNote({
        id: 'sop-active',
        docKind: 'sop',
        sopStatus: 'active',
        reviewDueOn: '2027-03-01',
        reviewOverdue: false,
      }),
      makeNote({
        id: 'sop-draft',
        docKind: 'sop',
        sopStatus: 'draft',
      }),
      makeNote({
        id: 'sop-archived',
        docKind: 'sop',
        sopStatus: 'archived',
      }),
      makeNote({
        id: 'wiki-only',
        docKind: 'note',
        visibility: 'org',
        editableByOrg: true,
      }),
      makeNote({
        id: 'private-note',
        docKind: 'note',
        visibility: 'private',
        editableByOrg: true,
      }),
      makeNote({
        id: 'trashed-sop',
        docKind: 'sop',
        sopStatus: 'active',
        reviewOverdue: true,
        editableByOrg: true,
        deletedAt: '2026-12-11T00:00:00Z',
      }),
    ];

    expect(computeGovernanceStats(notes, '2026-12-14')).toEqual({
      totalSops: 4,
      activeSops: 2,
      overdueReviewCount: 1,
      draftSops: 1,
      archivedSops: 1,
      wikiCount: 2,
    });
  });

  it('detects overdue active SOPs from todayIso even if reviewOverdue is omitted', () => {
    const notes: NoteSummary[] = [
      makeNote({
        id: 'sop-past',
        docKind: 'sop',
        sopStatus: 'active',
        reviewDueOn: '2026-12-01',
        reviewOverdue: undefined,
      }),
    ];
    expect(computeGovernanceStats(notes, '2026-12-14').overdueReviewCount).toBe(1);
    expect(computeGovernanceStats(notes, '2026-11-01').overdueReviewCount).toBe(0);
  });
});

describe('filterAndSortGovernanceNotes (#8780)', () => {
  const overdueEarly = makeNote({
    id: 'n-overdue-early',
    title: 'Quy trình hoàn tiền',
    docKind: 'sop',
    sopStatus: 'active',
    reviewDueOn: '2026-10-15',
    reviewOverdue: true,
    verifiedByName: 'Chị Lan',
    tags: ['tai-chinh', 'hoan-tien'],
    updatedAt: '2026-12-01T10:00:00Z',
  });
  const overdueLate = makeNote({
    id: 'n-overdue-late',
    title: 'Quy trình xuất kho',
    docKind: 'sop',
    sopStatus: 'active',
    reviewDueOn: '2026-11-20',
    reviewOverdue: true,
    updatedAt: '2026-12-12T10:00:00Z',
  });
  const activeUpcoming = makeNote({
    id: 'n-active-upcoming',
    title: 'Quy trình onboarding nhân sự',
    docKind: 'sop',
    sopStatus: 'active',
    reviewDueOn: '2027-02-01',
    reviewOverdue: false,
    updatedAt: '2026-12-09T10:00:00Z',
  });
  const draftChild = makeNote({
    id: 'n-draft-child',
    title: 'Checklist kiểm kê cuối tháng',
    parentNoteId: 'n-overdue-late',
    docKind: 'sop',
    sopStatus: 'draft',
    reviewDueOn: null,
    updatedAt: '2026-12-13T12:00:00Z',
  });
  const archivedSop = makeNote({
    id: 'n-archived',
    title: 'Quy trình cũ 2024',
    docKind: 'sop',
    sopStatus: 'archived',
    updatedAt: '2026-11-01T08:00:00Z',
  });
  const wikiPage = makeNote({
    id: 'n-wiki',
    title: 'Sổ tay văn hóa nhóm',
    docKind: 'note',
    visibility: 'org',
    editableByOrg: true,
    updatedAt: '2026-12-14T08:00:00Z',
  });
  const plainNote = makeNote({
    id: 'n-plain',
    title: 'Ghi chú cá nhân',
    docKind: 'note',
    visibility: 'private',
    editableByOrg: false,
  });

  const pool = [plainNote, wikiPage, archivedSop, draftChild, activeUpcoming, overdueLate, overdueEarly];

  it('sorts deterministically: overdue first, then reviewDueOn asc, then updatedAt desc', () => {
    const result = filterAndSortGovernanceNotes(pool, { todayIso: '2026-12-14' });
    expect(result.map((n) => n.id)).toEqual([
      'n-overdue-early',
      'n-overdue-late',
      'n-active-upcoming',
      'n-wiki',
      'n-draft-child',
      'n-archived',
    ]);
  });

  it('supports Vietnamese-folded search across title, verifier, tags, and parent path', () => {
    expect(filterAndSortGovernanceNotes(pool, { query: 'hoan tien' }).map((n) => n.id)).toEqual(['n-overdue-early']);
    expect(filterAndSortGovernanceNotes(pool, { query: 'chi lan' }).map((n) => n.id)).toEqual(['n-overdue-early']);
    expect(filterAndSortGovernanceNotes(pool, { query: 'xuat kho' }).map((n) => n.id)).toEqual([
      'n-overdue-late',
      'n-draft-child',
    ]);
  });

  it('filters by status, rootOnly, and optional needsMyAckOnly hook', () => {
    expect(filterAndSortGovernanceNotes(pool, { status: 'review_due' }).map((n) => n.id)).toEqual([
      'n-overdue-early',
      'n-overdue-late',
    ]);
    expect(filterAndSortGovernanceNotes(pool, { status: 'draft' }).map((n) => n.id)).toEqual(['n-draft-child']);
    expect(filterAndSortGovernanceNotes(pool, { status: 'archived' }).map((n) => n.id)).toEqual(['n-archived']);
    expect(filterAndSortGovernanceNotes(pool, { status: 'wiki' }).map((n) => n.id)).toEqual(['n-wiki']);
    expect(filterAndSortGovernanceNotes(pool, { status: 'draft', rootOnly: true })).toEqual([]);

    const ackMap = new Map<string, NoteAckSummary>([
      ['n-active-upcoming', { ackedCount: 2, targetCount: 5, needsMyAck: true }],
      ['n-overdue-early', { ackedCount: 5, targetCount: 5, needsMyAck: false }],
    ]);
    expect(
      filterAndSortGovernanceNotes(pool, { needsMyAckOnly: true, ackSummaryByNoteId: ackMap }).map((n) => n.id),
    ).toEqual(['n-active-upcoming']);
  });
});

describe('buildGovernanceParentPath & countSubpages cycle safety (#8780)', () => {
  it('builds ancestor breadcrumbs and counts descendants across multi-level hierarchies', () => {
    const root = makeNote({ id: 'root', title: 'Sổ tay vận hành' });
    const child = makeNote({ id: 'child', title: 'Kho vận', parentNoteId: 'root' });
    const grand = makeNote({ id: 'grand', title: 'Xuất kho', parentNoteId: 'child' });
    const trashedChild = makeNote({
      id: 'trashed',
      title: 'Bản xóa',
      parentNoteId: 'root',
      deletedAt: '2026-12-10T00:00:00Z',
    });
    const all = [root, child, grand, trashedChild];

    expect(buildGovernanceParentPath('root', all)).toBe('');
    expect(buildGovernanceParentPath('child', all)).toBe('Sổ tay vận hành');
    expect(buildGovernanceParentPath('grand', all)).toBe('Sổ tay vận hành / Kho vận');
    expect(countSubpages('root', all)).toBe(2);
    expect(countSubpages('child', all)).toBe(1);
    expect(countSubpages('grand', all)).toBe(0);
  });

  it('terminates safely on self-cycles and mutual parent cycles', () => {
    const selfCycle = makeNote({ id: 'self', title: 'Self', parentNoteId: 'self' });
    const cycleA = makeNote({ id: 'a', title: 'Node A', parentNoteId: 'b' });
    const cycleB = makeNote({ id: 'b', title: 'Node B', parentNoteId: 'a' });
    const notes = [selfCycle, cycleA, cycleB];

    expect(buildGovernanceParentPath('self', notes)).toBe('');
    expect(buildGovernanceParentPath('a', notes)).toBe('Node B');
    expect(countSubpages('self', notes)).toBe(0);
    expect(countSubpages('a', notes)).toBe(1);
    expect(countSubpages('b', notes)).toBe(1);
  });
});

describe('CSV injection neutralization & UTF-8 BOM export (#8780)', () => {
  it('neutralizes formula prefixes (=, +, -, @, tab, CR) and quotes commas, quotes, and newlines', () => {
    expect(escapeCsvCell('=SUM(A1:A5)')).toBe("'=SUM(A1:A5)");
    expect(escapeCsvCell('+cmd|/C calc')).toBe("'+cmd|/C calc");
    expect(escapeCsvCell('-1+2')).toBe("'-1+2");
    expect(escapeCsvCell('@SUM(1,2)')).toBe('"\'@SUM(1,2)"');
    expect(escapeCsvCell('\t=1+1')).toBe("'\t=1+1");
    expect(escapeCsvCell('\r=1+1')).toBe('"\'\r=1+1"');
    expect(escapeCsvCell('  =HYPERLINK("https://evil.example")')).toBe(
      '"\'  =HYPERLINK(""https://evil.example"")"',
    );
    expect(escapeCsvCell('Báo cáo, "Q4"\nDòng 2')).toBe('"Báo cáo, ""Q4""\nDòng 2"');
    expect(escapeCsvCell('Quy trình bình thường')).toBe('Quy trình bình thường');
  });

  it('builds UTF-8 BOM CSV with escaped formula payloads and optional Slice 4 columns', () => {
    const dangerousNote = makeNote({
      id: 'n-danger',
      title: '=HYPERLINK("http://evil.example","Click")',
      docKind: 'sop',
      sopStatus: 'active',
      reviewDueOn: '2026-11-01',
      reviewOverdue: true,
      verifiedByName: '@Admin',
      tags: ['+urgent', '-ops'],
    });
    const rows = buildGovernanceRows([dangerousNote], [dangerousNote], {
      todayIso: '2026-12-14',
      ackSummaryByNoteId: { 'n-danger': { ackedCount: 3, targetCount: 4, needsMyAck: true } },
      openCommentCountByNoteId: { 'n-danger': 2 },
    });

    const viCsv = buildGovernanceCsv(rows, 'vi');
    expect(viCsv.startsWith(CSV_UTF8_BOM)).toBe(true);
    expect(viCsv).toContain('Tiêu đề,Đường dẫn trang cha');
    expect(viCsv).toContain('Xác nhận đã đọc,Bình luận mở');
    expect(viCsv).toContain('"\'=HYPERLINK(""http://evil.example"",""Click"")"');
    expect(viCsv).toContain("'@Admin");
    expect(viCsv).toContain('"\'+urgent, -ops"');
    expect(viCsv).toContain('3/4,2');

    const enCsv = buildGovernanceCsv(rows, 'en');
    expect(enCsv.startsWith(CSV_UTF8_BOM)).toBe(true);
    expect(enCsv).toContain('Title,Parent path,Kind,SOP status');
    expect(enCsv).toContain('Review overdue');
    expect(governanceCsvFilename('My Org Co!', '2026-12-14')).toBe('ludy-sop-governance-my-org-co-2026-12-14.csv');
  });
});

describe('URL search parsing & permissions (#8780)', () => {
  it('parses ?view=governance without breaking existing params', () => {
    expect(parseNotesSearch({ view: 'governance' })).toEqual({ view: 'governance' });
    expect(parseNotesSearch({ view: 'documents', list: 'shared' })).toEqual({ list: 'shared' });
    expect(parseNotesSearch({ view: 'unknown', sop: 'sop' })).toEqual({ sop: 'sop' });
  });

  it('enforces backend-matching SOP manage and subpage creation guards', () => {
    const sharedOther = makeNote({ mine: false, visibility: 'org', editableByOrg: true });
    expect(canManageGovernanceSop(sharedOther, 'owner')).toBe(true);
    expect(canManageGovernanceSop(sharedOther, 'admin')).toBe(true);
    expect(canManageGovernanceSop(sharedOther, 'member')).toBe(false);
    expect(canManageGovernanceSop(sharedOther, 'viewer')).toBe(false);
    expect(canAddGovernanceSubpage(sharedOther, 'member')).toBe(true);
    expect(canAddGovernanceSubpage({ ...sharedOther, parentNoteId: 'root-id' }, 'owner')).toBe(false);
  });
});

describe('NoteGovernanceTable SSR & EN/VI parity (#8780)', () => {
  it('renders clean empty state with CTAs when no SOPs or Wiki pages exist', () => {
    const html = renderWithIntl(
      'vi',
      <NoteGovernanceTable
        slug="demo"
        notes={[makeNote({ id: 'plain-1', docKind: 'note', visibility: 'private' })]}
        role="owner"
        todayIso="2026-12-14"
        onOpenNote={vi.fn()}
        onCreateNote={vi.fn()}
        onSwitchToDocuments={vi.fn()}
      />,
    );
    expect(html).toContain('data-testid="governance-empty-state"');
    expect(html).toContain('Chưa có quy trình SOP hoặc trang Wiki nào');
    expect(html).toContain('data-testid="governance-empty-open-docs-btn"');
    expect(html).toContain('data-testid="governance-empty-create-note-btn"');
  });

  it('renders KPI strip, overdue highlight, breadcrumbs, optional Slice 4 columns, and role-gated actions', () => {
    const parent = makeNote({
      id: 'sop-parent',
      title: 'Sổ tay CSKH',
      docKind: 'sop',
      sopStatus: 'active',
      reviewDueOn: '2026-10-01',
      reviewOverdue: true,
      editableByOrg: true,
      mine: false,
      visibility: 'org',
    });
    const child = makeNote({
      id: 'sop-child',
      title: 'Quy trình đổi trả',
      parentNoteId: 'sop-parent',
      docKind: 'sop',
      sopStatus: 'draft',
      mine: false,
      visibility: 'org',
    });

    const ownerHtml = renderWithIntl(
      'vi',
      <NoteGovernanceTable
        slug="demo"
        notes={[parent, child]}
        role="owner"
        todayIso="2026-12-14"
        onOpenNote={vi.fn()}
        onVerifySop={vi.fn()}
        onCreateSubpage={vi.fn()}
        ackSummaryByNoteId={{ 'sop-parent': { ackedCount: 2, targetCount: 4, needsMyAck: true } }}
        openCommentCountByNoteId={{ 'sop-parent': 3 }}
      />,
    );

    expect(ownerHtml).toContain('data-testid="notes-governance-kpis"');
    expect(ownerHtml).toContain('data-testid="governance-row-sop-parent"');
    expect(ownerHtml).toContain('data-overdue="true"');
    expect(ownerHtml).toContain('data-testid="governance-parent-path-sop-child"');
    expect(ownerHtml).toContain('Sổ tay CSKH');
    expect(ownerHtml).toContain('data-testid="governance-subpages-badge-sop-parent"');
    expect(ownerHtml).toContain('data-testid="governance-verify-sop-parent"');
    expect(ownerHtml).toContain('data-testid="governance-subpage-sop-parent"');
    expect(ownerHtml).toContain('data-testid="governance-needs-ack-only"');
    expect(ownerHtml).toContain('2/4 đã đọc');
    expect(ownerHtml).toContain('3 mở');

    const viewerHtml = renderWithIntl(
      'en',
      <NoteGovernanceTable
        slug="demo"
        notes={[parent, child]}
        role="viewer"
        todayIso="2026-12-14"
        onOpenNote={vi.fn()}
        onVerifySop={vi.fn()}
        onCreateSubpage={vi.fn()}
      />,
    );

    expect(viewerHtml).toContain('Wiki &amp; SOP governance');
    expect(viewerHtml).not.toContain('data-testid="governance-verify-sop-parent"');
    expect(viewerHtml).not.toContain('data-testid="governance-subpage-sop-parent"');

    // Non-SOP Team Wiki page renders a single Wiki badge on mobile cards (no duplicate),
    // and overdue SOP without explicit reviewOverdue flag still renders review_due badge from todayIso.
    const wikiOnly = makeNote({
      id: 'wiki-only',
      title: 'Trang Wiki nhóm',
      docKind: 'note',
      visibility: 'org',
      editableByOrg: true,
    });
    const fallbackOverdue = makeNote({
      id: 'sop-fallback',
      title: 'SOP quá hạn theo ngày',
      docKind: 'sop',
      sopStatus: 'active',
      reviewDueOn: '2026-10-01',
      reviewOverdue: undefined,
    });
    const edgeHtml = renderWithIntl(
      'vi',
      <NoteGovernanceTable
        slug="demo"
        notes={[wikiOnly, fallbackOverdue]}
        role="owner"
        todayIso="2026-12-14"
        onOpenNote={vi.fn()}
      />,
    );
    const mobileCardMatch = edgeHtml.match(/data-testid="governance-card-wiki-only"[\s\S]*?<\/article>/);
    expect(mobileCardMatch).not.toBeNull();
    expect((mobileCardMatch?.[0].match(/Wiki nhóm/g) ?? []).length).toBe(1);
    expect(edgeHtml).toContain('data-sop-state="review_due"');
  });

  it('keeps identical EN and VI key sets under notes.governance', () => {
    const flatten = (obj: Record<string, unknown>, prefix = ''): string[] =>
      Object.entries(obj)
        .flatMap(([k, v]) => {
          const next = prefix ? `${prefix}.${k}` : k;
          return v && typeof v === 'object' && !Array.isArray(v)
            ? flatten(v as Record<string, unknown>, next)
            : [next];
        })
        .sort();

    expect(flatten(viMessages.notes.governance as unknown as Record<string, unknown>)).toEqual(
      flatten(en.notes.governance as unknown as Record<string, unknown>),
    );
  });
});
