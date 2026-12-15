// SPDX-License-Identifier: AGPL-3.0-only
// Wave 19B Slice 4 (Refs #8781, Refs #8774): unit, SSR, permission-gating, and EN/VI i18n parity tests
// for Document Comments & @Mentions Panel, SOP Read-Receipt Tracker UI, and Governance Ack/Comment Wiring.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_TIME_ZONE,
  NOTE_COMMENT_SECTION_HEADING_MAX,
  TODO_DETAILS_MAX,
  TODO_TITLE_MAX,
  type NoteCommentItem,
  type NoteSopAckSummary,
  type NoteSopGovernanceItem,
  type NoteSummary,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { buildGovernanceCsv, buildGovernanceRows } from '../src/lib/note-governance.ts';

vi.mock('../src/lib/api.ts', () => ({
  clientForOrg: vi.fn(),
  orpc: {
    org: {
      get: { queryOptions: () => ({ queryKey: ['org', 'get'], queryFn: async () => null }) },
    },
    notes: {
      key: () => ['notes'],
      list: { queryOptions: (opts: unknown) => ({ queryKey: ['notes', 'list', opts], queryFn: async () => [] }) },
      comments: {
        list: {
          queryOptions: (opts: unknown) => ({ queryKey: ['notes', 'comments', 'list', opts], queryFn: async () => [] }),
          key: (opts: unknown) => ['notes', 'comments', 'list', opts],
        },
      },
      sop: {
        ackSummary: {
          queryOptions: (opts: unknown) => ({ queryKey: ['notes', 'sop', 'ackSummary', opts], queryFn: async () => null }),
          key: (opts: unknown) => ['notes', 'sop', 'ackSummary', opts],
        },
        governanceList: {
          queryOptions: (opts: unknown) => ({ queryKey: ['notes', 'sop', 'governanceList', opts], queryFn: async () => [] }),
        },
      },
    },
  },
  errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error ?? '')),
}));

vi.mock('../src/components/notes-panel.tsx', () => ({
  refreshNotes: vi.fn(),
}));

const {
  NoteCommentsPanel,
  buildCommentTodoPayload,
  canEditNoteComment,
  canResolveOrDeleteNoteComment,
  countOpenNoteComments,
  extractActiveMentionQuery,
  filterNoteCommentThreads,
  groupNoteComments,
  normalizeCommentSectionAnchor,
  resolveCommentMemberLabel,
} = await import('../src/components/notes/note-comments-panel.tsx');

const {
  NoteSopReadReceipt,
  computeAckCompletionPercent,
  groupAckMembersByStatus,
} = await import('../src/components/notes/note-sop-read-receipt.tsx');

const {
  NoteGovernanceTable,
  mapGovernanceListToLookups,
} = await import('../src/components/notes/note-governance-table.tsx');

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

function makeNote(overrides: Partial<NoteSummary> = {}): NoteSummary {
  return {
    id: '00000000-0000-4000-8000-000000000101',
    authorUserId: '00000000-0000-4000-8000-000000000001',
    mine: true,
    notebookId: null,
    sourceMeetingId: null,
    sourceKind: null,
    visibility: 'org',
    editableByOrg: true,
    parentNoteId: null,
    lastEditedBy: null,
    lastEditedByName: null,
    docKind: 'sop',
    sopStatus: 'active',
    reviewDueOn: '2027-06-01',
    verifiedBy: null,
    verifiedByName: null,
    verifiedAt: null,
    reviewOverdue: false,
    title: 'Quy trình duyệt chi nội bộ',
    tags: ['tai-chinh'],
    pinned: false,
    tainted: false,
    revision: 3,
    createdAt: '2026-12-01T08:00:00Z',
    updatedAt: '2026-12-10T09:00:00Z',
    archivedAt: null,
    deletedAt: null,
    ...overrides,
  };
}

function makeComment(overrides: Partial<NoteCommentItem> = {}): NoteCommentItem {
  return {
    id: '00000000-0000-4000-8000-000000000201',
    noteId: '00000000-0000-4000-8000-000000000101',
    parentCommentId: null,
    authorUserId: '00000000-0000-4000-8000-000000000001',
    authorName: 'Chị Lan',
    sectionHeading: 'Bước 1: Kiểm tra chứng từ',
    body: 'Cần bổ sung hạn mức duyệt chi dưới 5 triệu.',
    mentionedUserIds: ['00000000-0000-4000-8000-000000000002'],
    mentionedUsers: [{ userId: '00000000-0000-4000-8000-000000000002', name: 'Anh Minh' }],
    resolvedAt: null,
    resolvedBy: null,
    resolvedByName: null,
    createdAt: '2026-12-12T08:00:00Z',
    updatedAt: '2026-12-12T08:00:00Z',
    ...overrides,
  };
}

describe('NoteCommentsPanel helpers & SSR (#8781)', () => {
  it('groups 1-level threads, filters open/resolved/all, and counts open top-level comments', () => {
    const openRoot = makeComment({ id: 'c-open' });
    const reply = makeComment({
      id: 'c-reply',
      parentCommentId: 'c-open',
      sectionHeading: null,
      body: 'Đã cập nhật xong.',
    });
    const resolvedRoot = makeComment({
      id: 'c-resolved',
      resolvedAt: '2026-12-13T10:00:00Z',
      resolvedBy: 'u-1',
    });

    const threads = groupNoteComments([openRoot, reply, resolvedRoot]);
    expect(threads).toHaveLength(2);
    expect(threads[0]?.root.id).toBe('c-open');
    expect(threads[0]?.replies.map((r) => r.id)).toEqual(['c-reply']);
    expect(filterNoteCommentThreads(threads, 'open').map((t) => t.root.id)).toEqual(['c-open']);
    expect(filterNoteCommentThreads(threads, 'resolved').map((t) => t.root.id)).toEqual(['c-resolved']);
    expect(filterNoteCommentThreads(threads, 'all').map((t) => t.root.id)).toEqual(['c-open', 'c-resolved']);
    expect(countOpenNoteComments([openRoot, reply, resolvedRoot])).toBe(1);
  });

  it('enforces backend-matching edit, resolve, and delete visibility permissions', () => {
    const comment = makeComment({ authorUserId: 'u-author' });
    const noteOther = makeNote({ authorUserId: 'u-note-owner', mine: false });

    expect(canEditNoteComment(comment, 'u-author')).toBe(true);
    expect(canEditNoteComment(comment, 'u-note-owner')).toBe(false);
    expect(canEditNoteComment(comment, undefined)).toBe(false);

    expect(canResolveOrDeleteNoteComment(comment, noteOther, 'u-author', 'member')).toBe(true);
    expect(canResolveOrDeleteNoteComment(comment, noteOther, 'u-note-owner', 'member')).toBe(true);
    expect(canResolveOrDeleteNoteComment(comment, noteOther, 'u-other', 'owner')).toBe(true);
    expect(canResolveOrDeleteNoteComment(comment, noteOther, 'u-other', 'admin')).toBe(true);
    expect(canResolveOrDeleteNoteComment(comment, noteOther, 'u-other', 'member')).toBe(false);
    expect(canResolveOrDeleteNoteComment(comment, noteOther, 'u-author', 'viewer')).toBe(false);
    expect(canResolveOrDeleteNoteComment(comment, noteOther, 'u-author', undefined)).toBe(false);
  });

  it('extracts active @mention tokens, caps section anchors at 160 chars, and builds bounded personal to-do payloads', () => {
    expect(extractActiveMentionQuery('Nhờ @Minh')).toBe('Minh');
    expect(extractActiveMentionQuery('@')).toBe('');
    expect(extractActiveMentionQuery('email@example.com')).toBeNull();
    expect(extractActiveMentionQuery('Bình luận thường')).toBeNull();

    expect(normalizeCommentSectionAnchor(`  ${'A'.repeat(200)}  `).length).toBe(NOTE_COMMENT_SECTION_HEADING_MAX);
    expect(resolveCommentMemberLabel({ userId: 'u-1', displayName: '  An  ', email: 'an@example.com' })).toBe('An');
    expect(resolveCommentMemberLabel({ userId: 'u-2', displayName: null, email: 'b@example.com' })).toBe('b@example.com');

    const longBody = 'Kiểm tra lại chứng từ '.repeat(600);
    const note = makeNote({ id: 'note-1', title: 'SOP Kế toán' });
    const viPayload = buildCommentTodoPayload(
      { body: longBody, sectionHeading: 'Mục 2', authorName: 'Chị Lan' },
      note,
      'vi',
    );
    expect(viPayload.sourceNoteId).toBe('note-1');
    expect(viPayload.title.length).toBeLessThanOrEqual(TODO_TITLE_MAX);
    expect(viPayload.details.length).toBeLessThanOrEqual(TODO_DETAILS_MAX);
    expect(viPayload.details).toContain('Tài liệu: SOP Kế toán');
    expect(viPayload.details).toContain('Mục: Mục 2');

    const enPayload = buildCommentTodoPayload(
      { body: 'Fix step 2', sectionHeading: 'Step 2', authorName: 'Lan' },
      note,
      'en',
    );
    expect(enPayload.title).toBe('Fix step 2');
    expect(enPayload.details).toContain('Document: SOP Kế toán');
  });

  it('renders comments panel with Auto-ToC anchors, @mentions, replies, and hides on private notes or viewers', () => {
    const sharedNote = makeNote({ visibility: 'org', deletedAt: null });
    const rootComment = makeComment({ id: 'c-1', authorUserId: 'u-1' });
    const replyComment = makeComment({
      id: 'c-2',
      parentCommentId: 'c-1',
      authorUserId: 'u-2',
      authorName: 'Anh Minh',
      sectionHeading: null,
      body: 'Tôi sẽ chỉnh mục này hôm nay.',
      mentionedUserIds: [],
      mentionedUsers: [],
    });

    const html = renderWithProviders(
      'vi',
      <NoteCommentsPanel
        note={sharedNote}
        slug="demo"
        role="member"
        currentUserId="u-1"
        bodyValue={'# Quy trình\n\n## Bước 1: Kiểm tra chứng từ\n\n## Bước 2: Phê duyệt'}
        initialComments={[rootComment, replyComment]}
        initialMembers={[
          { userId: 'u-1', displayName: 'Chị Lan', email: 'lan@example.com', role: 'owner' },
          { userId: 'u-2', displayName: 'Anh Minh', email: 'minh@example.com', role: 'member' },
        ]}
        skipLiveQueries
      />,
    );

    expect(html).toContain('data-testid="note-comments-panel"');
    expect(html).toContain('data-testid="note-comments-open-badge"');
    expect(html).toContain('1 mở');
    expect(html).toContain('data-testid="note-comment-section-select"');
    expect(html).toContain('Bước 1: Kiểm tra chứng từ');
    expect(html).toContain('Bước 2: Phê duyệt');
    expect(html).toContain('data-testid="note-comment-mention-select"');
    expect(html).toContain('@Anh Minh');
    expect(html).toContain('data-testid="note-comment-reply-c-2"');
    expect(html).toContain('data-testid="note-comment-edit-btn-c-1"');
    expect(html).not.toContain('data-testid="note-comment-edit-btn-c-2"');
    expect(html).toContain('data-testid="note-comment-todo-btn-c-1"');

    // Hidden for private notes
    const privateHtml = renderWithProviders(
      'vi',
      <NoteCommentsPanel
        note={makeNote({ visibility: 'private' })}
        slug="demo"
        role="owner"
        currentUserId="u-1"
        bodyValue="## Riêng tư"
        skipLiveQueries
      />,
    );
    expect(privateHtml).toBe('');

    // Hidden for read-only viewers
    const viewerHtml = renderWithProviders(
      'vi',
      <NoteCommentsPanel
        note={sharedNote}
        slug="demo"
        role="viewer"
        currentUserId="u-3"
        bodyValue="## Chung"
        skipLiveQueries
      />,
    );
    expect(viewerHtml).toBe('');
  });
});

describe('NoteSopReadReceipt helpers & SSR (#8781)', () => {
  const activeSharedSop = makeNote({
    visibility: 'org',
    docKind: 'sop',
    sopStatus: 'active',
    deletedAt: null,
    revision: 3,
  });

  const baseSummary: NoteSopAckSummary = {
    noteId: activeSharedSop.id,
    currentRevision: 3,
    totalMembers: 3,
    acknowledgedCurrentCount: 1,
    acknowledgedOutdatedCount: 1,
    pendingCount: 1,
    myAck: { acknowledgedRevision: null, acknowledgedAt: null, status: 'pending' },
    members: [
      { userId: 'u-1', name: 'Chị Lan', role: 'owner', status: 'current', acknowledgedRevision: 3, acknowledgedAt: '2026-12-13T08:00:00Z' },
      { userId: 'u-2', name: 'Anh Minh', role: 'member', status: 'outdated', acknowledgedRevision: 1, acknowledgedAt: '2026-12-10T08:00:00Z' },
      { userId: 'u-3', name: 'Bé Hoa', role: 'member', status: 'pending', acknowledgedRevision: null, acknowledgedAt: null },
    ],
  };

  it('groups members by status and computes bounded completion percentage', () => {
    const grouped = groupAckMembersByStatus(baseSummary.members ?? []);
    expect(grouped.current.map((m) => m.userId)).toEqual(['u-1']);
    expect(grouped.outdated.map((m) => m.userId)).toEqual(['u-2']);
    expect(grouped.pending.map((m) => m.userId)).toEqual(['u-3']);
    expect(computeAckCompletionPercent(0, 0)).toBe(0);
    expect(computeAckCompletionPercent(1, 3)).toBe(33);
    expect(computeAckCompletionPercent(3, 3)).toBe(100);
    expect(computeAckCompletionPercent(5, 3)).toBe(100);
  });

  it('renders pending, outdated, current states and hides for non-active/private SOPs or viewers', () => {
    const pendingHtml = renderWithProviders(
      'vi',
      <NoteSopReadReceipt
        note={activeSharedSop}
        slug="demo"
        role="owner"
        initialSummary={baseSummary}
        skipLiveQueries
      />,
    );
    expect(pendingHtml).toContain('data-testid="note-sop-ack-btn"');
    expect(pendingHtml).toContain('Tôi đã đọc và hiểu SOP này');
    expect(pendingHtml).toContain('data-testid="note-sop-ack-tracker-trigger"');
    expect(pendingHtml).toContain('1/3 thành viên đã đọc');

    const outdatedHtml = renderWithProviders(
      'vi',
      <NoteSopReadReceipt
        note={activeSharedSop}
        slug="demo"
        role="member"
        initialSummary={{
          ...baseSummary,
          myAck: { acknowledgedRevision: 1, acknowledgedAt: '2026-12-10T08:00:00Z', status: 'outdated' },
          members: undefined,
        }}
        skipLiveQueries
      />,
    );
    expect(outdatedHtml).toContain('data-testid="note-sop-ack-outdated-banner"');
    expect(outdatedHtml).toContain('v1 -&gt; v3');
    expect(outdatedHtml).toContain('data-testid="note-sop-reack-btn"');
    expect(outdatedHtml).toContain('Xác nhận lại bản mới');
    expect(outdatedHtml).not.toContain('data-testid="note-sop-ack-tracker-trigger"');
    expect(outdatedHtml).toContain('data-testid="note-sop-ack-summary-count"');

    const currentHtml = renderWithProviders(
      'en',
      <NoteSopReadReceipt
        note={activeSharedSop}
        slug="demo"
        role="owner"
        initialSummary={{
          ...baseSummary,
          myAck: { acknowledgedRevision: 3, acknowledgedAt: '2026-12-13T08:00:00Z', status: 'current' },
        }}
        skipLiveQueries
      />,
    );
    expect(currentHtml).toContain('data-testid="note-sop-ack-current-badge"');
    expect(currentHtml).toContain('Acknowledged v3');

    // Hidden for draft SOP, private SOP, or viewer
    expect(
      renderWithProviders(
        'vi',
        <NoteSopReadReceipt
          note={makeNote({ sopStatus: 'draft' })}
          slug="demo"
          role="owner"
          initialSummary={baseSummary}
          skipLiveQueries
        />,
      ),
    ).toBe('');
    expect(
      renderWithProviders(
        'vi',
        <NoteSopReadReceipt
          note={makeNote({ visibility: 'private' })}
          slug="demo"
          role="owner"
          initialSummary={baseSummary}
          skipLiveQueries
        />,
      ),
    ).toBe('');
    expect(
      renderWithProviders(
        'vi',
        <NoteSopReadReceipt
          note={activeSharedSop}
          slug="demo"
          role="viewer"
          initialSummary={baseSummary}
          skipLiveQueries
        />,
      ),
    ).toBe('');
  });
});

describe('Governance table live ack & comment enrichment (#8781)', () => {
  it('maps notes.sop.governance_list items into lookup maps, renders columns + filter pill, and exports CSV', () => {
    const activeSop = makeNote({ id: 'sop-1', title: 'SOP Xuất hóa đơn', docKind: 'sop', sopStatus: 'active' });
    const draftSop = makeNote({ id: 'sop-2', title: 'SOP Nháp mới', docKind: 'sop', sopStatus: 'draft' });
    const wikiPage = makeNote({ id: 'wiki-1', title: 'Sổ tay nhân sự', docKind: 'note', editableByOrg: true });

    const items: NoteSopGovernanceItem[] = [
      {
        noteId: 'sop-1',
        ackCurrentCount: 2,
        ackOutdatedCount: 1,
        ackTotalMembers: 4,
        myAckStatus: 'outdated',
        openCommentCount: 3,
        resolvedCommentCount: 1,
      },
      {
        noteId: 'sop-2',
        ackCurrentCount: 0,
        ackOutdatedCount: 0,
        ackTotalMembers: 4,
        myAckStatus: 'na',
        openCommentCount: 0,
        resolvedCommentCount: 0,
      },
      {
        noteId: 'wiki-1',
        ackCurrentCount: 0,
        ackOutdatedCount: 0,
        ackTotalMembers: 0,
        myAckStatus: 'na',
        openCommentCount: 2,
        resolvedCommentCount: 0,
      },
    ];

    const { ackSummaryByNoteId, openCommentCountByNoteId } = mapGovernanceListToLookups(items);

    expect(ackSummaryByNoteId.get('sop-1')).toEqual({ ackedCount: 2, targetCount: 4, needsMyAck: true });
    expect(ackSummaryByNoteId.has('sop-2')).toBe(false);
    expect(ackSummaryByNoteId.has('wiki-1')).toBe(false);
    expect(openCommentCountByNoteId.get('sop-1')).toBe(3);
    expect(openCommentCountByNoteId.get('wiki-1')).toBe(2);

    const html = renderWithProviders(
      'vi',
      <NoteGovernanceTable
        slug="demo"
        notes={[activeSop, draftSop, wikiPage]}
        role="owner"
        todayIso="2026-12-14"
        onOpenNote={vi.fn()}
        ackSummaryByNoteId={ackSummaryByNoteId}
        openCommentCountByNoteId={openCommentCountByNoteId}
      />,
    );

    expect(html).toContain('data-testid="governance-needs-ack-only"');
    expect(html).toContain('Cần tôi xác nhận đọc');
    expect(html).toContain('data-testid="governance-ack-sop-1"');
    expect(html).toContain('2/4 đã đọc');
    expect(html).toContain('Cần xác nhận');
    expect(html).toContain('data-testid="governance-comments-sop-1"');
    expect(html).toContain('3 mở');
    expect(html).toContain('data-testid="governance-mobile-ack-sop-1"');
    expect(html).toContain('data-testid="governance-mobile-comments-wiki-1"');

    const rows = buildGovernanceRows([activeSop, wikiPage], [activeSop, wikiPage], {
      todayIso: '2026-12-14',
      ackSummaryByNoteId,
      openCommentCountByNoteId,
    });
    const csv = buildGovernanceCsv(rows, 'vi');
    expect(csv).toContain('Xác nhận đã đọc,Bình luận mở');
    expect(csv).toContain('2/4,3');
    expect(csv).toContain(',2');
  });

  it('keeps identical EN and VI key sets with zero em dashes under notes.comments and notes.sopReadReceipt', () => {
    const flatten = (obj: Record<string, unknown>, prefix = ''): Array<[string, string]> =>
      Object.entries(obj)
        .flatMap(([k, v]) => {
          const next = prefix ? `${prefix}.${k}` : k;
          return v && typeof v === 'object' && !Array.isArray(v)
            ? flatten(v as Record<string, unknown>, next)
            : [[next, String(v)] as [string, string]];
        })
        .sort(([a], [b]) => a.localeCompare(b));

    for (const section of ['comments', 'sopReadReceipt'] as const) {
      const viEntries = flatten(viMessages.notes[section] as unknown as Record<string, unknown>);
      const enEntries = flatten(en.notes[section] as unknown as Record<string, unknown>);
      expect(viEntries.map(([k]) => k)).toEqual(enEntries.map(([k]) => k));
      for (const [, value] of [...viEntries, ...enEntries]) {
        expect(value).not.toContain('\u2014');
      }
    }
  });
});
