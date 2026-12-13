// SPDX-License-Identifier: AGPL-3.0-only
// Unit & SSR tests for Meetings -> Notes Wave 18A SOP handoff (#8597):
// SaveSummaryAsNote 1-click SOP button, org vs private SOP copy, NoteSopBadge + Vy standardize trigger,
// ProcedureResult SOP draft badge + Vy standardize button, nextMeetingSopReviewDate helper, and EN/VI i18n parity.
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProcedureAnswer, ProcedureSaved } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';

const state = vi.hoisted(() => ({
  client: null as unknown as import('@tanstack/react-query').QueryClient,
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['kernel', 'meetings', 'notes'] }),
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    to,
    params,
    children,
    ...rest
  }: {
    to: string;
    params?: Record<string, string>;
    children?: React.ReactNode;
    className?: string;
  }) => {
    const href = Object.entries(params ?? {}).reduce((acc, [k, v]) => acc.replace(`$${k}`, v), to);
    return (
      <a href={href} {...rest}>
        {children}
      </a>
    );
  },
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.client = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), queryClient: state.client, errorMessage: String };
});

const { SaveSummaryAsNote, resolveSummaryNoteSnapshot } = await import('../src/components/meeting-results.tsx');
const { ProcedureResult } = await import('../src/components/meeting-procedure.tsx');
const { nextMeetingSopReviewDate } = await import('../src/components/meeting-sop-handoff.tsx');

const wrap = (node: React.ReactNode, locale: 'vi' | 'en' = 'vi') =>
  renderToStaticMarkup(
    <QueryClientProvider client={state.client}>
      <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );

describe('Meetings -> Notes Wave 18A SOP handoff (#8597)', () => {
  beforeEach(() => {
    state.client.clear();
  });

  it('offers 1-click Save as SOP when the summary note is not yet an SOP, without dialog triggers on SSR', () => {
    const htmlVi = wrap(
      <SaveSummaryAsNote meetingId="m1" visibility="attendees" slug="acme" />,
      'vi',
    );
    expect(htmlVi).toContain('data-testid="save-summary-as-sop"');
    expect(htmlVi).toContain('Lưu thành quy trình SOP');
    expect(htmlVi).toContain('max-md:min-h-11');
    expect(htmlVi).not.toContain('data-testid="standardize-summary-sop-vy"');
    expect(htmlVi).not.toContain('aria-haspopup="dialog"');

    const htmlEn = wrap(
      <SaveSummaryAsNote meetingId="m1" visibility="org" slug="acme" />,
      'en',
    );
    expect(htmlEn).toContain('data-testid="save-summary-as-sop"');
    expect(htmlEn).toContain('Save as SOP');
    expect(htmlEn).not.toContain('aria-haspopup="dialog"');
  });

  it('shows NoteSopBadge, Standardize SOP with Vy button, and #6108 org/private copy when already saved as SOP', () => {
    const privateSopHtml = wrap(
      <SaveSummaryAsNote
        meetingId="m1"
        visibility="attendees"
        slug="acme"
        initialSavedNoteId="note-1"
        initialSavedNoteRevision={2}
        initialSavedNoteDocKind="sop"
        initialSavedNoteSopStatus="draft"
        initialSavedNoteReviewDueOn={null}
      />,
      'vi',
    );
    expect(privateSopHtml).toContain('data-testid="standardize-summary-sop-vy"');
    expect(privateSopHtml).toContain('Chuẩn hóa SOP với Vy');
    expect(privateSopHtml).toContain('data-testid="note-sop-status-badge"');
    expect(privateSopHtml).toContain('data-sop-state="draft"');
    expect(privateSopHtml).toContain('quy trình SOP riêng của bạn');
    expect(privateSopHtml).not.toContain('data-testid="save-summary-as-sop"');

    const sharedSopHtml = wrap(
      <SaveSummaryAsNote
        meetingId="m1"
        visibility="org"
        slug="acme"
        initialSavedNoteId="note-2"
        initialSavedNoteRevision={3}
        initialSavedNoteDocKind="sop"
        initialSavedNoteSopStatus="active"
        initialSavedNoteReviewDueOn="2028-01-01"
      />,
      'en',
    );
    expect(sharedSopHtml).toContain('data-testid="standardize-summary-sop-vy"');
    expect(sharedSopHtml).toContain('Standardize SOP with Vy');
    expect(sharedSopHtml).toContain('data-sop-state="active"');
    expect(sharedSopHtml).toContain('Saved as a shared SOP');
  });

  it('renders NoteSopBadge and Standardize SOP with Vy button on saved ProcedureResult while keeping existing saved/link copy', () => {
    const answer: ProcedureAnswer = {
      runId: '11111111-1111-4111-8111-111111111111',
      proposal: {
        title: 'Quy trình đóng sổ tháng',
        steps: [{ text: 'Kiểm tra chứng từ', who: 'An', cites: [12] }],
      },
      reason: null,
      errorCode: null,
      dropped: 0,
    };
    const saved: ProcedureSaved = {
      meetingId: 'm1',
      noteId: '22222222-2222-4222-8222-222222222222',
      revision: 1,
    };
    const html = wrap(
      <ProcedureResult
        answer={answer}
        slug="acme"
        onJump={() => undefined}
        onSave={() => undefined}
        saving={false}
        saved={saved}
        saveError={null}
      />,
      'vi',
    );
    expect(html).toContain('data-testid="procedure-saved"');
    expect(html).toContain('Đã lưu thành ghi chú riêng của bạn.');
    expect(html).toContain('data-testid="procedure-note-link"');
    expect(html).toContain('Mở ghi chú');
    expect(html).toContain('data-testid="note-sop-status-badge"');
    expect(html).toContain('data-sop-state="draft"');
    expect(html).toContain('data-testid="procedure-standardize-sop-btn"');
    expect(html).toContain('Chuẩn hóa SOP với Vy');
    expect(html).toContain('max-md:min-h-11');
  });

  it('reconciles optimistic local SOP state with fresher server handoffQuery props', () => {
    const optimistic = {
      noteId: 'note-1',
      revision: 1,
      docKind: 'sop' as const,
      sopStatus: 'draft' as const,
      reviewDueOn: null,
    };
    // Before handoffQuery refetches, optimistic state is shown.
    expect(
      resolveSummaryNoteSnapshot(
        { noteId: null, revision: null, docKind: null, sopStatus: null, reviewDueOn: null },
        optimistic,
      ),
    ).toEqual(optimistic);
    // Once handoffQuery resolves with the same or newer revision (e.g. activated in Notes), server truth wins.
    const fresherServer = {
      noteId: 'note-1',
      revision: 3,
      docKind: 'sop' as const,
      sopStatus: 'active' as const,
      reviewDueOn: '2027-09-01',
    };
    expect(resolveSummaryNoteSnapshot(fresherServer, optimistic)).toEqual(fresherServer);
    // Same revision (e.g. saveAsSop returned existing active SOP before handoffQuery settled) lets server status win.
    const sameRevActive = {
      noteId: 'note-1',
      revision: 1,
      docKind: 'sop' as const,
      sopStatus: 'active' as const,
      reviewDueOn: '2027-06-01',
    };
    expect(resolveSummaryNoteSnapshot(sameRevActive, optimistic)).toEqual(sameRevActive);
  });

  it('computes review due date and keeps EN/VI copy parity for all new SOP handoff keys', () => {
    expect(nextMeetingSopReviewDate('2026-12-13', 90)).toBe('2027-03-13');
    expect(nextMeetingSopReviewDate('2026-12-13', 180)).toBe('2027-06-11');
    expect(nextMeetingSopReviewDate('2026-12-13', 365)).toBe('2027-12-13');

    const resultKeys = [
      'saveAsSop',
      'standardizeSopWithVy',
      'savedAsSopOrg',
      'savedAsSopPrivate',
      'savedAsSopToast',
      'standardizedSopToast',
    ] as const;
    for (const key of resultKeys) {
      expect(viMessages.meetings.results[key].length).toBeGreaterThan(0);
      expect(viMessages.meetings.results[key].length).toBeLessThanOrEqual(140);
      expect(en.meetings.results[key].length).toBeGreaterThan(0);
      expect(en.meetings.results[key].length).toBeLessThanOrEqual(140);
    }

    const procedureKeys = ['standardizeSop', 'standardizedSopToast'] as const;
    for (const key of procedureKeys) {
      expect(viMessages.meetings.procedure[key].length).toBeGreaterThan(0);
      expect(viMessages.meetings.procedure[key].length).toBeLessThanOrEqual(140);
      expect(en.meetings.procedure[key].length).toBeGreaterThan(0);
      expect(en.meetings.procedure[key].length).toBeLessThanOrEqual(140);
    }
  });
});
