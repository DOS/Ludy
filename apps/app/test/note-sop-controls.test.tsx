// SPDX-License-Identifier: AGPL-3.0-only
// Wave 37D Slice 2 (Refs #11751): component, interactive DOM, governance table, CSV, and EN/VI i18n parity
// tests for tamper-evident SOP revision sign-off stamps (`NoteSopControlBar`, `NoteSopSignoffStamp`, `NoteGovernanceTable`).
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_TIME_ZONE, type NoteSummary } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import {
  buildGovernanceCsv,
  buildGovernanceRows,
  filterAndSortGovernanceNotes,
  formatShortSha256,
  needsSopReapproval,
} from '../src/lib/note-governance.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

vi.mock('../src/lib/api.ts', () => ({
  clientForOrg: vi.fn(),
  orpc: {},
  errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error ?? '')),
}));

vi.mock('../src/components/notes-panel.tsx', () => ({
  refreshNotes: vi.fn(),
}));

vi.mock('@ludy/ui/components/popover', async () => {
  const { cloneElement, createContext, isValidElement, useContext, useState } = await import('react');
  const PopoverCtx = createContext<{ open: boolean; setOpen: (v: boolean) => void }>({
    open: false,
    setOpen: () => undefined,
  });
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
    PopoverTrigger: ({
      render,
      children,
      ...rest
    }: { render?: ReactNode; children?: ReactNode } & Record<string, unknown>) => {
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
    PopoverTitle: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => (
      <div {...rest}>{children}</div>
    ),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { NoteSopControlBar, NoteSopSignoffStamp } = await import('../src/components/notes/note-sop-controls.tsx');
const { NoteGovernanceTable } = await import('../src/components/notes/note-governance-table.tsx');

const SAMPLE_SHA = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

function makeNote(overrides: Partial<NoteSummary> = {}): NoteSummary {
  return {
    id: '00000000-0000-4000-8000-000000000099',
    authorUserId: 'u-author',
    mine: true,
    notebookId: null,
    sourceMeetingId: null,
    sourceKind: null,
    visibility: 'org',
    editableByOrg: true,
    parentNoteId: null,
    lastEditedBy: 'u-author',
    lastEditedByName: 'An Tác giả',
    docKind: 'sop',
    sopStatus: 'active',
    reviewDueOn: '2027-06-01',
    verifiedBy: 'u-owner',
    verifiedByName: 'Chị Lan',
    verifiedAt: '2026-12-20T08:00:00Z',
    verifiedRevision: 4,
    verifiedContentSha256: SAMPLE_SHA,
    verifiedSignoffNote: 'Đã duyệt quy trình thu tiền Q4',
    reviewOverdue: false,
    title: 'SOP Thu tiền khách hàng',
    tags: ['tai-chinh'],
    pinned: false,
    tainted: false,
    revision: 4,
    createdAt: '2026-12-01T08:00:00Z',
    updatedAt: '2026-12-20T08:00:00Z',
    archivedAt: null,
    deletedAt: null,
    ...overrides,
  };
}

function renderWithIntl(locale: 'vi' | 'en', node: ReactNode): string {
  return renderToStaticMarkup(
    <IntlProvider locale={locale} timeZone={DEFAULT_TIME_ZONE} messages={catalog(locale)}>
      {node}
    </IntlProvider>,
  );
}

function setInputValue(node: FakeDomNode, value: string): void {
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
  const setter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')?.set;
  setter?.call(node, value);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function clickNode(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('Expected DOM node to click');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

describe('SOP sign-off pure helpers (#11751)', () => {
  it('formats short SHA-256 safely and detects active SOPs needing re-approval', () => {
    expect(formatShortSha256(SAMPLE_SHA)).toBe('e3b0c442');
    expect(formatShortSha256(`  ${SAMPLE_SHA.toUpperCase()}  `)).toBe('e3b0c442');
    expect(formatShortSha256('short')).toBeNull();
    expect(formatShortSha256('zzzzzzzz')).toBeNull();
    expect(formatShortSha256(null)).toBeNull();

    expect(needsSopReapproval(makeNote({ verifiedAt: null }))).toBe(true);
    expect(needsSopReapproval(makeNote({ verifiedAt: '2026-12-20T08:00:00Z' }))).toBe(false);
    expect(needsSopReapproval(makeNote({ sopStatus: 'draft', verifiedAt: null }))).toBe(false);
    expect(needsSopReapproval(makeNote({ deletedAt: '2026-12-21T00:00:00Z', verifiedAt: null }))).toBe(false);
  });

  it('indexes sign-off note & short SHA in governance search and escapes sign-off note in CSV export', () => {
    const signed = makeNote({
      id: 'sop-signed',
      verifiedSignoffNote: '=HYPERLINK("https://evil.test","Duyệt")',
    });
    expect(filterAndSortGovernanceNotes([signed], { query: 'e3b0c442' }).map((n) => n.id)).toEqual(['sop-signed']);
    expect(filterAndSortGovernanceNotes([signed], { query: 'duyet' }).map((n) => n.id)).toEqual(['sop-signed']);

    const rows = buildGovernanceRows([signed], [signed], { todayIso: '2026-12-22' });
    const viCsv = buildGovernanceCsv(rows, 'vi');
    expect(viCsv).toContain('Bản đã duyệt,Mã băm SHA-256,Ghi chú ký duyệt');
    expect(viCsv).toContain(`4,${SAMPLE_SHA}`);
    expect(viCsv).toContain('"\'=HYPERLINK(""https://evil.test"",""Duyệt"")"');
  });
});

describe('NoteSopControlBar & NoteSopSignoffStamp SSR (#11751)', () => {
  it('renders tamper-evident sign-off pill and sign-off note in VI and EN', () => {
    const signed = makeNote();

    const viHtml = renderWithIntl(
      'vi',
      <NoteSopControlBar
        note={signed}
        canManageSop
        pending={false}
        disabled={false}
        todayIso="2026-12-22"
        onUpdateSop={vi.fn()}
      />,
    );
    expect(viHtml).toContain('data-testid="note-sop-signoff-stamp"');
    expect(viHtml).toContain('Đã duyệt bản 4 · #e3b0c442');
    expect(viHtml).toContain('data-testid="note-sop-signoff-note"');
    expect(viHtml).toContain('Đã duyệt quy trình thu tiền Q4');
    expect(viHtml).not.toContain('data-testid="note-sop-needs-reapproval-badge"');
    expect(viHtml).not.toContain('data-testid="note-sop-quick-signoff-btn"');

    const enHtml = renderWithIntl('en', <NoteSopSignoffStamp note={signed} />);
    expect(enHtml).toContain('Signed rev 4 · #e3b0c442');
  });

  it('renders Needs re-approval badge and 1-click Sign off rev button when edited after approval', () => {
    const editedAfterSignoff = makeNote({
      revision: 5,
      verifiedBy: null,
      verifiedByName: null,
      verifiedAt: null,
      verifiedRevision: null,
      verifiedContentSha256: null,
      verifiedSignoffNote: null,
    });

    const managerHtml = renderWithIntl(
      'vi',
      <NoteSopControlBar
        note={editedAfterSignoff}
        canManageSop
        pending={false}
        disabled={false}
        todayIso="2026-12-22"
        onUpdateSop={vi.fn()}
      />,
    );
    expect(managerHtml).toContain('data-testid="note-sop-needs-reapproval-badge"');
    expect(managerHtml).toContain('Cần duyệt lại');
    expect(managerHtml).toContain('data-testid="note-sop-quick-signoff-btn"');
    expect(managerHtml).toContain('Ký duyệt bản 5');
    expect(managerHtml).toContain('max-md:min-h-11');
    expect(managerHtml).not.toContain('data-testid="note-sop-signoff-stamp"');

    const readOnlyHtml = renderWithIntl(
      'en',
      <NoteSopControlBar
        note={editedAfterSignoff}
        canManageSop={false}
        pending={false}
        disabled={false}
        todayIso="2026-12-22"
        onUpdateSop={vi.fn()}
      />,
    );
    expect(readOnlyHtml).toContain('Needs re-approval');
    expect(readOnlyHtml).not.toContain('data-testid="note-sop-quick-signoff-btn"');

    // Archived SOPs must not show a 1-click quick sign-off button that silently reactivates them.
    const archivedHtml = renderWithIntl(
      'vi',
      <NoteSopControlBar
        note={makeNote({ sopStatus: 'archived', verifiedAt: null, verifiedRevision: null, verifiedContentSha256: null })}
        canManageSop
        pending={false}
        disabled={false}
        todayIso="2026-12-22"
        onUpdateSop={vi.fn()}
      />,
    );
    expect(archivedHtml).not.toContain('data-testid="note-sop-quick-signoff-btn"');
  });

  it('surfaces sign-off stamp, sign-off note, Needs re-approval badge, and rev button in NoteGovernanceTable', () => {
    const signed = makeNote({ id: 'sop-1' });
    const needsReapproval = makeNote({
      id: 'sop-2',
      title: 'SOP Xuất kho mới sửa',
      revision: 7,
      verifiedBy: null,
      verifiedByName: null,
      verifiedAt: null,
      verifiedRevision: null,
      verifiedContentSha256: null,
      verifiedSignoffNote: null,
    });

    const html = renderWithIntl(
      'vi',
      <NoteGovernanceTable
        slug="demo"
        notes={[signed, needsReapproval]}
        role="owner"
        todayIso="2026-12-22"
        onOpenNote={vi.fn()}
        onVerifySop={vi.fn()}
      />,
    );
    expect(html).toContain('Đã duyệt bản 4 · #e3b0c442');
    expect(html).toContain('data-testid="governance-signoff-note-sop-1"');
    expect(html).toContain('data-testid="governance-needs-reapproval-sop-2"');
    expect(html).toContain('data-testid="governance-mobile-needs-reapproval-sop-2"');
    expect(html).toContain('Ký duyệt bản 7');
    expect(html).toContain('aria-label="Ký duyệt bản 7 cho SOP Xuất kho mới sửa"');
  });
});

describe('NoteSopControlBar interactive sign-off flows (#11751)', () => {
  const domHarness = createScopedDomHarness();

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  function mountBar(node: ReactNode) {
    const body = domHarness.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    (globalThis.document as unknown as Record<string, unknown>).onchange = null;
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    return {
      container,
      render: async () => {
        await act(async () => {
          root.render(
            <IntlProvider locale="vi" timeZone={DEFAULT_TIME_ZONE} messages={catalog('vi')}>
              {node}
            </IntlProvider>,
          );
        });
      },
    };
  }

  it('triggers 1-click quick sign-off and submits optional signoffNote from Manage popover', async () => {
    const onUpdateSop = vi.fn();
    const unverified = makeNote({
      revision: 6,
      reviewDueOn: null,
      verifiedBy: null,
      verifiedByName: null,
      verifiedAt: null,
      verifiedRevision: null,
      verifiedContentSha256: null,
      verifiedSignoffNote: null,
    });

    const { container, render } = mountBar(
      <NoteSopControlBar
        note={unverified}
        canManageSop
        pending={false}
        disabled={false}
        todayIso="2026-12-22"
        defaultManageOpen
        onUpdateSop={onUpdateSop}
      />,
    );
    await render();

    // 1. 1-click quick sign-off on bar.
    const quickBtn = container.querySelector('[data-testid="note-sop-quick-signoff-btn"]');
    await act(async () => {
      clickNode(quickBtn);
    });
    expect(onUpdateSop).toHaveBeenLastCalledWith({
      docKind: 'sop',
      sopStatus: 'active',
      reviewDueOn: '2027-06-20',
    });

    // 2. Type optional sign-off note in Manage popover and click verify button.
    const noteInput = container.querySelector('[data-testid="note-sop-signoff-note-input"]');
    expect(noteInput).not.toBeNull();
    await act(async () => {
      setInputValue(noteInput!, '  Chốt áp dụng toàn công ty  ');
    });
    const verifyBtn = container.querySelector('[data-testid="note-sop-verify-btn"]');
    await act(async () => {
      clickNode(verifyBtn);
    });
    expect(onUpdateSop).toHaveBeenLastCalledWith({
      docKind: 'sop',
      sopStatus: 'active',
      reviewDueOn: '2027-06-20',
      signoffNote: 'Chốt áp dụng toàn công ty',
    });

    // Preserves typed signoffNote while verifiedAt has not changed (e.g. if mutation failed/conflicted).
    expect(noteInput!.value).toBe('  Chốt áp dụng toàn công ty  ');
  });

  it('keeps full VI and EN i18n parity for new SOP sign-off keys', () => {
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
    expect(flatten(viMessages.notes.governance as unknown as Record<string, unknown>)).toEqual(
      flatten(en.notes.governance as unknown as Record<string, unknown>),
    );
  });
});
