// SPDX-License-Identifier: AGPL-3.0-only
// Wave 17A Slice 1 (Refs #8343, Refs #8337): unit and SSR tests for collaborative Wiki toggle & badge,
// last-edited attribution, revision conflict reload banner, 2-level sub-page tree grouping, and EN/VI i18n parity.
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_TIME_ZONE, type NoteSummary } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import {
  buildNoteBreadcrumbs,
  buildNoteTree,
  countNoteTreeDescendants,
  getNoteSubtreeHeight,
  getNoteSubtreeIds,
} from '../src/lib/notes.ts';

vi.mock('../src/lib/api.ts', () => ({
  errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error ?? '')),
  takeOrgLeftNotice: () => null,
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to, search, ...rest }: { children?: ReactNode; to?: string; search?: Record<string, unknown> } & Record<string, unknown>) => (
    <a href={`${to ?? ''}?note=${String(search?.note ?? '')}`} {...rest}>
      {children}
    </a>
  ),
}));

const {
  NoteLastEditedAttribution,
  NoteRevisionConflictBanner,
  NoteSubpageTreeList,
  NoteWikiToggle,
} = await import('../src/components/note-wiki-controls.tsx');
const { NoteBreadcrumbs, filterReparentTargets } = await import('../src/components/notes/note-breadcrumbs.tsx');

function renderWithIntl(locale: 'vi' | 'en', node: ReactNode): string {
  return renderToStaticMarkup(
    <IntlProvider locale={locale} timeZone={DEFAULT_TIME_ZONE} messages={catalog(locale)}>
      {node}
    </IntlProvider>,
  );
}

function makeNote(overrides: Partial<NoteSummary> & { id: string; title: string }): NoteSummary {
  return {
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

describe('buildNoteTree, buildNoteBreadcrumbs & subtree helpers (5-level Wiki sub-pages, #8343, #8776)', () => {
  it('builds a recursive 5-level tree preserving sibling order and depth metadata', () => {
    const l1 = makeNote({ id: 'l-1', title: 'Sổ tay nhân sự' });
    const l2a = makeNote({ id: 'l-2a', title: 'Quy định nghỉ phép', parentNoteId: 'l-1' });
    const l2b = makeNote({ id: 'l-2b', title: 'Chính sách thưởng', parentNoteId: 'l-1' });
    const l3 = makeNote({ id: 'l-3', title: 'Nghỉ phép năm', parentNoteId: 'l-2a' });
    const l4 = makeNote({ id: 'l-4', title: 'Đơn xin nghỉ', parentNoteId: 'l-3' });
    const l5 = makeNote({ id: 'l-5', title: 'Mẫu phê duyệt', parentNoteId: 'l-4' });
    const standalone = makeNote({ id: 'p-2', title: 'Ghi chú độc lập' });

    const tree = buildNoteTree([l1, l2a, standalone, l2b, l3, l4, l5]);
    expect(tree.map((n) => n.note.id)).toEqual(['l-1', 'p-2']);
    expect(tree[0]?.depth).toBe(1);
    expect(tree[0]?.children.map((c) => c.note.id)).toEqual(['l-2a', 'l-2b']);
    expect(tree[0]?.children[0]?.depth).toBe(2);
    expect(tree[0]?.children[0]?.children[0]?.note.id).toBe('l-3');
    expect(tree[0]?.children[0]?.children[0]?.depth).toBe(3);
    expect(tree[0]?.children[0]?.children[0]?.children[0]?.note.id).toBe('l-4');
    expect(tree[0]?.children[0]?.children[0]?.children[0]?.depth).toBe(4);
    expect(tree[0]?.children[0]?.children[0]?.children[0]?.children[0]?.note.id).toBe('l-5');
    expect(tree[0]?.children[0]?.children[0]?.children[0]?.children[0]?.depth).toBe(5);
    expect(countNoteTreeDescendants(tree[0]!)).toBe(5);
    expect(tree[1]?.children).toEqual([]);
  });

  it('keeps orphans, cycles, self-references, and depth-6 overflow nodes visible without infinite recursion', () => {
    const orphan = makeNote({ id: 'c-orphan', title: 'Trang con bị lọc cha', parentNoteId: 'missing-parent' });
    const l1 = makeNote({ id: 'l-1', title: 'Cấp 1' });
    const l2 = makeNote({ id: 'l-2', title: 'Cấp 2', parentNoteId: 'l-1' });
    const l3 = makeNote({ id: 'l-3', title: 'Cấp 3', parentNoteId: 'l-2' });
    const l4 = makeNote({ id: 'l-4', title: 'Cấp 4', parentNoteId: 'l-3' });
    const l5 = makeNote({ id: 'l-5', title: 'Cấp 5', parentNoteId: 'l-4' });
    const l6 = makeNote({ id: 'l-6', title: 'Cấp 6 vượt giới hạn', parentNoteId: 'l-5' });
    const selfRef = makeNote({ id: 's-1', title: 'Tự trỏ', parentNoteId: 's-1' });
    const cycA = makeNote({ id: 'cyc-a', title: 'Chu trình A', parentNoteId: 'cyc-b' });
    const cycB = makeNote({ id: 'cyc-b', title: 'Chu trình B', parentNoteId: 'cyc-a' });

    const tree = buildNoteTree([orphan, l1, l2, l3, l4, l5, l6, selfRef, cycA, cycB]);
    expect(tree.map((n) => n.note.id)).toEqual(['c-orphan', 'l-1', 's-1', 'l-6', 'cyc-a']);
    expect(tree[4]?.children.map((c) => c.note.id)).toEqual(['cyc-b']);
    expect(tree[4]?.children[0]?.children).toEqual([]);
  });

  it('computes breadcrumbs, subtree IDs, subtree height, and safe reparent targets', () => {
    const l1 = makeNote({ id: 'l-1', title: 'Cấp 1', editableByOrg: true });
    const l2 = makeNote({ id: 'l-2', title: 'Cấp 2', parentNoteId: 'l-1', editableByOrg: true });
    const l3 = makeNote({ id: 'l-3', title: 'Cấp 3', parentNoteId: 'l-2', editableByOrg: true });
    const l4 = makeNote({ id: 'l-4', title: 'Cấp 4', parentNoteId: 'l-3', editableByOrg: true });
    const subRoot = makeNote({ id: 's-1', title: 'Nhánh 1', editableByOrg: true });
    const subMid = makeNote({ id: 's-2', title: 'Nhánh 2', parentNoteId: 's-1', editableByOrg: true });
    const subLeaf = makeNote({ id: 's-3', title: 'Nhánh 3', parentNoteId: 's-2', editableByOrg: true });
    const privNote = makeNote({ id: 'priv-1', title: 'Riêng tư', visibility: 'private' });
    const otherReadOnly = makeNote({
      id: 'ro-1',
      title: 'Chỉ đọc người khác',
      mine: false,
      authorUserId: 'u-2',
      visibility: 'org',
      editableByOrg: false,
    });
    const all = [l1, l2, l3, l4, subRoot, subMid, subLeaf, privNote, otherReadOnly];

    expect(buildNoteBreadcrumbs('l-4', all).map((n) => n.id)).toEqual(['l-1', 'l-2', 'l-3', 'l-4']);
    expect([...getNoteSubtreeIds('s-1', all)].sort()).toEqual(['s-1', 's-2', 's-3']);
    expect(getNoteSubtreeHeight('s-1', all)).toBe(2);
    expect(getNoteSubtreeHeight('s-2', all)).toBe(1);
    expect(getNoteSubtreeHeight('s-3', all)).toBe(0);

    // Moving subRoot (height 2): valid targets must have targetDepth + 1 + 2 <= 5 (so targetDepth <= 2),
    // excluding self/descendants, private parents for org notes, and read-only foreign org notes for non-managers.
    const targetsForMember = filterReparentTargets(subRoot, all, { isOrgManager: false });
    expect(targetsForMember.map((item) => item.note.id)).toEqual(['l-1', 'l-2']);
    expect(targetsForMember[1]?.pathLabel).toBe('Cấp 1 / Cấp 2');

    // Org manager can also attach under read-only foreign org notes at depth <= 2.
    const targetsForManager = filterReparentTargets(subRoot, all, { isOrgManager: true });
    expect(targetsForManager.map((item) => item.note.id)).toEqual(['l-1', 'l-2', 'ro-1']);
  });
});

describe('NoteWikiToggle (#8343)', () => {
  it('renders switch toggle for author/manager on shared org notes and hides on private notes', () => {
    const sharedOff = renderWithIntl(
      'vi',
      <NoteWikiToggle visibility="org" editableByOrg={false} canToggle onToggle={vi.fn()} />,
    );
    expect(sharedOff).toContain('data-testid="note-wiki-editable-toggle"');
    expect(sharedOff).toContain('role="switch"');
    expect(sharedOff).toContain('aria-checked="false"');
    expect(sharedOff).toContain('Cho phép cả nhóm cùng sửa (Wiki)');

    const sharedOn = renderWithIntl(
      'vi',
      <NoteWikiToggle visibility="org" editableByOrg canToggle onToggle={vi.fn()} />,
    );
    expect(sharedOn).toContain('aria-checked="true"');

    const priv = renderWithIntl(
      'vi',
      <NoteWikiToggle visibility="private" editableByOrg={false} canToggle onToggle={vi.fn()} />,
    );
    expect(priv).toBe('');
  });

  it('renders read-only Wiki badge for collaborating members without toggle permission', () => {
    const html = renderWithIntl(
      'vi',
      <NoteWikiToggle visibility="org" editableByOrg canToggle={false} onToggle={vi.fn()} />,
    );
    expect(html).toContain('data-testid="note-wiki-badge"');
    expect(html).toContain('Wiki nhóm');
    expect(html).not.toContain('note-wiki-editable-toggle');

    const nonWiki = renderWithIntl(
      'vi',
      <NoteWikiToggle visibility="org" editableByOrg={false} canToggle={false} onToggle={vi.fn()} />,
    );
    expect(nonWiki).toBe('');
  });
});

describe('NoteLastEditedAttribution & NoteRevisionConflictBanner (#8343)', () => {
  it('renders last edited attribution in VI and EN with former-member fallback', () => {
    const viNamed = renderWithIntl(
      'vi',
      <NoteLastEditedAttribution lastEditedBy="u-2" lastEditedByName="Minh" />,
    );
    expect(viNamed).toContain('data-testid="note-last-edited-by"');
    expect(viNamed).toContain('Sửa lần cuối bởi Minh');

    const enNamed = renderWithIntl(
      'en',
      <NoteLastEditedAttribution lastEditedBy="u-2" lastEditedByName="Minh" />,
    );
    expect(enNamed).toContain('Last edited by Minh');

    const former = renderWithIntl('vi', <NoteLastEditedAttribution lastEditedBy="u-2" lastEditedByName={null} />);
    expect(former).toContain('Sửa lần cuối bởi thành viên cũ');

    const empty = renderWithIntl('vi', <NoteLastEditedAttribution lastEditedBy={null} lastEditedByName={null} />);
    expect(empty).toBe('');
  });

  it('renders crisp revision conflict banner with 1-click reload latest button', () => {
    const viHtml = renderWithIntl('vi', <NoteRevisionConflictBanner onReload={vi.fn()} />);
    expect(viHtml).toContain('data-testid="note-revision-conflict-banner"');
    expect(viHtml).toContain('role="alert"');
    expect(viHtml).toContain('data-testid="note-reload-latest-btn"');
    expect(viHtml).toContain('Tải bản mới nhất');

    const enHtml = renderWithIntl('en', <NoteRevisionConflictBanner onReload={vi.fn()} />);
    expect(enHtml).toContain('Load latest version');
  });
});

describe('NoteSubpageTreeList & NoteBreadcrumbs (#8343, #8776)', () => {
  it('renders recursive multi-level tree, descendant count badge, + subpage action only for depth < 5, and collapses cleanly', () => {
    const l1 = makeNote({ id: 'l-1', title: 'Trang cấp 1' });
    const l2 = makeNote({ id: 'l-2', title: 'Trang cấp 2', parentNoteId: 'l-1' });
    const l3 = makeNote({ id: 'l-3', title: 'Trang cấp 3', parentNoteId: 'l-2' });
    const l4 = makeNote({ id: 'l-4', title: 'Trang cấp 4', parentNoteId: 'l-3' });
    const l5 = makeNote({ id: 'l-5', title: 'Trang cấp 5', parentNoteId: 'l-4' });

    const expandedHtml = renderWithIntl(
      'vi',
      <NoteSubpageTreeList
        notes={[l1, l2, l3, l4, l5]}
        slug="demo"
        back={{ list: 'shared' }}
        activeNoteId="l-3"
        collapsedParents={new Set()}
        onToggleParent={vi.fn()}
        onCreateSubpage={vi.fn()}
        renderMeta={() => <span>meta</span>}
      />,
    );
    expect(expandedHtml).toContain('data-testid="note-subpages-list-l-1"');
    expect(expandedHtml).toContain('data-testid="note-subpages-list-l-4"');
    expect(expandedHtml).toContain('aria-expanded="true"');
    expect(expandedHtml).toContain('Trang cấp 5');
    expect(expandedHtml).toContain('4 trang con');
    expect(expandedHtml).toContain('data-testid="note-tree-add-subpage-l-4"');
    expect(expandedHtml).not.toContain('data-testid="note-tree-add-subpage-l-5"');

    const collapsedHtml = renderWithIntl(
      'vi',
      <NoteSubpageTreeList
        notes={[l1, l2, l3]}
        slug="demo"
        back={{ list: 'shared' }}
        activeNoteId="l-1"
        collapsedParents={new Set(['l-1'])}
        onToggleParent={vi.fn()}
        renderMeta={() => <span>meta</span>}
      />,
    );
    expect(collapsedHtml).toContain('aria-expanded="false"');
    expect(collapsedHtml).not.toContain('data-testid="note-subpages-list-l-1"');
  });

  it('renders full clickable breadcrumb trail and reparent trigger in VI and EN', () => {
    const l1 = makeNote({ id: 'l-1', title: 'Sổ tay gốc' });
    const l2 = makeNote({ id: 'l-2', title: 'Nhân sự', parentNoteId: 'l-1' });
    const l3 = makeNote({ id: 'l-3', title: 'Nghỉ phép', parentNoteId: 'l-2' });

    const viHtml = renderWithIntl(
      'vi',
      <NoteBreadcrumbs
        note={l3}
        notes={[l1, l2, l3]}
        slug="demo"
        back={{ list: 'shared' }}
        canReparent
        isOrgManager
        onReparent={vi.fn()}
      />,
    );
    expect(viHtml).toContain('data-testid="note-breadcrumbs"');
    expect(viHtml).toContain('data-testid="note-parent-breadcrumb"');
    expect(viHtml).toContain('data-testid="note-breadcrumb-link-l-1"');
    expect(viHtml).toContain('data-testid="note-breadcrumb-link-l-2"');
    expect(viHtml).toContain('data-testid="note-breadcrumb-current"');
    expect(viHtml).toContain('Gốc');
    expect(viHtml).toContain('Sổ tay gốc');
    expect(viHtml).toContain('Nhân sự');
    expect(viHtml).toContain('Nghỉ phép');
    expect(viHtml).toContain('data-testid="note-reparent-trigger"');
    expect(viHtml).toContain('Chuyển trang cha');

    const enHtml = renderWithIntl(
      'en',
      <NoteBreadcrumbs
        note={l1}
        notes={[l1, l2, l3]}
        slug="demo"
        back={{ list: 'shared' }}
        canReparent
        isOrgManager={false}
        onReparent={vi.fn()}
      />,
    );
    expect(enHtml).toContain('Root');
    expect(enHtml).toContain('Move page');
    expect(enHtml).not.toContain('data-testid="note-parent-breadcrumb"');
  });
});

describe('notes.wiki EN/VI i18n parity (#8343)', () => {
  it('keeps identical non-empty keys in VI and EN, VI <= 140 chars, and zero em/en dashes', () => {
    const viWiki = viMessages.notes.wiki;
    const enWiki = en.notes.wiki;
    expect(Object.keys(viWiki).sort()).toEqual(Object.keys(enWiki).sort());
    for (const [key, val] of Object.entries(viWiki)) {
      expect(val.trim().length, `vi notes.wiki.${key}`).toBeGreaterThan(0);
      expect(val.length, `vi notes.wiki.${key} <= 140`).toBeLessThanOrEqual(140);
      expect(val, `vi notes.wiki.${key} no em/en dash`).not.toMatch(/[—–]/);
    }
    for (const [key, val] of Object.entries(enWiki)) {
      expect(val.trim().length, `en notes.wiki.${key}`).toBeGreaterThan(0);
      expect(val, `en notes.wiki.${key} no em/en dash`).not.toMatch(/[—–]/);
    }
  });
});
