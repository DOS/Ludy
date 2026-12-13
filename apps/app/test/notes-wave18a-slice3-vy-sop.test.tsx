// SPDX-License-Identifier: AGPL-3.0-only
// Wave 18A Slice 3 (#8534, Epic #8531): unit & SSR tests for NoteSopVyDialog,
// deterministic AI-off mode banner, verified internal [[Note Title]] link formatting,
// explicit human apply helper, org/note-switch stale guard, and EN/VI i18n parity.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_TIME_ZONE,
  NOTE_BODY_MAX,
  type NoteSopSuggestedLink,
  type NoteStandardizeSopResult,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';

vi.mock('../src/lib/api.ts', () => ({
  clientForOrg: () => ({
    notes: {
      standardizeSop: vi.fn(),
      update: vi.fn(),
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

vi.mock('@ludy/ui/components/checkbox', () => ({
  Checkbox: ({
    id,
    checked,
    disabled,
    ...rest
  }: { id?: string; checked?: boolean; disabled?: boolean } & Record<string, unknown>) => (
    <input
      type="checkbox"
      id={id}
      checked={Boolean(checked)}
      disabled={disabled}
      readOnly
      data-testid={typeof rest['data-testid'] === 'string' ? rest['data-testid'] : undefined}
    />
  ),
}));

const {
  NoteSopVyDialog,
  buildAppliedSopBody,
  canApplySopDraft,
  formatSopWikiLinkToken,
  isCurrentSopRequest,
} = await import('../src/components/notes/note-sop-vy-dialog.tsx');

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

const LINK_A: NoteSopSuggestedLink = {
  noteId: '11111111-1111-4111-8111-111111111111',
  title: 'Chính sách hoàn tiền',
  reason: 'Liên quan theo từ khóa: hoàn tiền',
};

const LINK_B: NoteSopSuggestedLink = {
  noteId: '22222222-2222-4222-8222-222222222222',
  title: 'Quy trình xuất hóa đơn',
  reason: 'Liên quan theo từ khóa: hóa đơn',
};

describe('NoteSopVyDialog & pure SOP helpers (#8534)', () => {
  it('validates draft title/body bounds cleanly in canApplySopDraft', () => {
    expect(canApplySopDraft('', '## Mục tiêu\nTest', false)).toBe(false);
    expect(canApplySopDraft('   ', '## Mục tiêu\nTest', false)).toBe(false);
    expect(canApplySopDraft('SOP: Hoàn tiền', '## Mục tiêu\nTest', true)).toBe(false);
    expect(canApplySopDraft('SOP: Hoàn tiền', '## Mục tiêu\nTest', false)).toBe(true);
    expect(canApplySopDraft('x'.repeat(201), 'body', false)).toBe(false);
  });

  it('guards against org switches, note switches, and dialog reopen stale responses', () => {
    const active = { slug: 'org-a', noteId: 'note-1', seq: 2 };
    expect(isCurrentSopRequest({ slug: 'org-a', noteId: 'note-1', seq: 2 }, active)).toBe(true);
    expect(isCurrentSopRequest({ slug: 'org-b', noteId: 'note-1', seq: 2 }, active)).toBe(false);
    expect(isCurrentSopRequest({ slug: 'org-a', noteId: 'note-2', seq: 2 }, active)).toBe(false);
    expect(isCurrentSopRequest({ slug: 'org-a', noteId: 'note-1', seq: 1 }, active)).toBe(false);
  });

  it('appends clean Related Notes wikilinks only when checked and disambiguates duplicate titles', () => {
    const baseBody = '## Mục tiêu\nHoàn tiền trong 7 ngày.';

    expect(buildAppliedSopBody(baseBody, [], 'vi')).toBe(baseBody);

    const withLinksVi = buildAppliedSopBody(baseBody, [LINK_A, LINK_B], 'vi');
    expect(withLinksVi).toContain('## Tài liệu liên quan');
    expect(withLinksVi).toContain('- [[Chính sách hoàn tiền]] (Liên quan theo từ khóa: hoàn tiền)');
    expect(withLinksVi).toContain('- [[Quy trình xuất hóa đơn]] (Liên quan theo từ khóa: hóa đơn)');

    const withLinksEn = buildAppliedSopBody(baseBody, [LINK_A], 'en');
    expect(withLinksEn).toContain('## Related Notes');
    expect(withLinksEn).toContain('- [[Chính sách hoàn tiền]]');

    const dupLinks: NoteSopSuggestedLink[] = [
      { noteId: LINK_A.noteId, title: 'Quy trình thanh toán', reason: 'Bản 1' },
      { noteId: LINK_B.noteId, title: 'Quy trình thanh toán', reason: 'Bản 2' },
    ];
    const withDups = buildAppliedSopBody(baseBody, dupLinks, 'vi');
    expect(withDups).toContain(`[[${LINK_A.noteId}|Quy trình thanh toán]]`);
    expect(withDups).toContain(`[[${LINK_B.noteId}|Quy trình thanh toán]]`);

    expect(formatSopWikiLinkToken({ noteId: LINK_A.noteId, title: 'A [v2] | B' })).toBe(
      `[[${LINK_A.noteId}|A v2 B]]`,
    );

    // When draftBody is near NOTE_BODY_MAX, trim base instead of slicing appended [[Title]] mid-token.
    const nearLimit = 'a'.repeat(NOTE_BODY_MAX - 10);
    const boundedWithLink = buildAppliedSopBody(nearLimit, [LINK_A], 'vi');
    expect(boundedWithLink.length).toBeLessThanOrEqual(NOTE_BODY_MAX);
    expect(boundedWithLink).toContain('## Tài liệu liên quan');
    expect(boundedWithLink).toContain('- [[Chính sách hoàn tiền]] (Liên quan theo từ khóa: hoàn tiền)');
  });

  it('renders AI-off deterministic SOP draft with @Vy draft badge, mode hint, checkboxes, and explicit Apply button', () => {
    const offResult: NoteStandardizeSopResult = {
      ai: 'off',
      draftTitle: 'SOP: Xử lý hoàn tiền khách hàng',
      draftBody: '## Mục tiêu\nHoàn tiền đúng quy định.\n\n## Các bước thực hiện\n1. Kiểm tra đơn.',
      suggestedReviewDays: 90,
      suggestedLinks: [LINK_A, LINK_B],
      tainted: true,
    };

    const html = renderWithProviders(
      'vi',
      <NoteSopVyDialog
        slug="hoa-sen"
        noteId="33333333-3333-4333-8333-333333333333"
        noteRevision={3}
        open
        onOpenChange={vi.fn()}
        onApplied={vi.fn()}
        initialResult={offResult}
      />,
    );

    expect(html).toContain('data-testid="note-sop-vy-dialog"');
    expect(html).toContain(viMessages.notes.sopVy.draftBadge);
    expect(html).toContain(viMessages.notes.sopVy.modeDeterministic);
    expect(html).toContain(viMessages.notes.sopVy.modeHintOff);
    expect(html).toContain('Rà soát mỗi 90 ngày');
    expect(html).toContain('[[Chính sách hoàn tiền]]');
    expect(html).toContain('[[Quy trình xuất hóa đơn]]');
    expect(html).toContain(`data-testid="note-sop-vy-link-checkbox-${LINK_A.noteId}"`);
    expect(html).toContain('data-testid="note-sop-vy-apply"');
    expect(html).toContain(viMessages.notes.sopVy.applyAction);
  });

  it('renders Vy AI badge without fallback banner when ai === "used"', () => {
    const aiResult: NoteStandardizeSopResult = {
      ai: 'used',
      draftTitle: 'SOP: Onboarding New Hires',
      draftBody: '## Objective\nStandardize onboarding.',
      suggestedReviewDays: 180,
      suggestedLinks: [],
      tainted: true,
    };

    const html = renderWithProviders(
      'en',
      <NoteSopVyDialog
        slug="hoa-sen"
        noteId="33333333-3333-4333-8333-333333333333"
        noteRevision={4}
        open
        onOpenChange={vi.fn()}
        onApplied={vi.fn()}
        initialResult={aiResult}
      />,
    );

    expect(html).toContain(en.notes.sopVy.modeAi);
    expect(html).not.toContain('data-testid="note-sop-vy-mode-hint"');
    expect(html).toContain('Review every 180 days');
    expect(html).toContain('data-testid="note-sop-vy-links-empty"');
  });

  it('maintains strict EN/VI i18n key parity for notes.sopVy', () => {
    expect(Object.keys(viMessages.notes.sopVy).sort()).toEqual(Object.keys(en.notes.sopVy).sort());
  });
});
