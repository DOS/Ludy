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
import { buildNoteTree } from '../src/lib/notes.ts';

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

describe('buildNoteTree (2-level Wiki sub-pages, #8343)', () => {
  it('groups level-2 sub-pages under their parent preserving order', () => {
    const parent = makeNote({ id: 'p-1', title: 'Sổ tay nhân sự' });
    const childA = makeNote({ id: 'c-1', title: 'Quy định nghỉ phép', parentNoteId: 'p-1' });
    const childB = makeNote({ id: 'c-2', title: 'Chính sách thưởng', parentNoteId: 'p-1' });
    const standalone = makeNote({ id: 'p-2', title: 'Ghi chú độc lập' });

    const tree = buildNoteTree([parent, childA, standalone, childB]);
    expect(tree.map((n) => n.note.id)).toEqual(['p-1', 'p-2']);
    expect(tree[0]?.children.map((c) => c.id)).toEqual(['c-1', 'c-2']);
    expect(tree[1]?.children).toEqual([]);
  });

  it('keeps orphaned sub-pages and malformed depth-3/self items visible as top-level roots', () => {
    const orphan = makeNote({ id: 'c-orphan', title: 'Trang con bị lọc cha', parentNoteId: 'missing-parent' });
    const parent = makeNote({ id: 'p-1', title: 'Gốc' });
    const child = makeNote({ id: 'c-1', title: 'Cấp 2', parentNoteId: 'p-1' });
    const grandChild = makeNote({ id: 'g-1', title: 'Cấp 3 lỗi', parentNoteId: 'c-1' });
    const selfRef = makeNote({ id: 's-1', title: 'Tự trỏ', parentNoteId: 's-1' });

    const tree = buildNoteTree([orphan, parent, child, grandChild, selfRef]);
    expect(tree.map((n) => n.note.id)).toEqual(['c-orphan', 'p-1', 'g-1', 's-1']);
    expect(tree[1]?.children.map((c) => c.id)).toEqual(['c-1']);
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

describe('NoteSubpageTreeList (#8343)', () => {
  it('renders expanded sub-page list and collapses when parent id is in collapsedParents', () => {
    const parent = makeNote({ id: 'parent-1', title: 'Trang cha' });
    const child = makeNote({ id: 'child-1', title: 'Trang con 1', parentNoteId: 'parent-1' });

    const expandedHtml = renderWithIntl(
      'vi',
      <NoteSubpageTreeList
        notes={[parent, child]}
        slug="demo"
        back={{ list: 'shared' }}
        activeNoteId="parent-1"
        collapsedParents={new Set()}
        onToggleParent={vi.fn()}
        renderMeta={() => <span>meta</span>}
      />,
    );
    expect(expandedHtml).toContain('data-testid="note-subpages-list-parent-1"');
    expect(expandedHtml).toContain('aria-expanded="true"');
    expect(expandedHtml).toContain('Trang con 1');
    expect(expandedHtml).toContain('1 trang con');

    const collapsedHtml = renderWithIntl(
      'vi',
      <NoteSubpageTreeList
        notes={[parent, child]}
        slug="demo"
        back={{ list: 'shared' }}
        activeNoteId="parent-1"
        collapsedParents={new Set(['parent-1'])}
        onToggleParent={vi.fn()}
        renderMeta={() => <span>meta</span>}
      />,
    );
    expect(collapsedHtml).toContain('aria-expanded="false"');
    expect(collapsedHtml).not.toContain('data-testid="note-subpages-list-parent-1"');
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
