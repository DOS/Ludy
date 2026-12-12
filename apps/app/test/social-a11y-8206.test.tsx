// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for #8206:
// 1. Social notifications rows show a visible focus-visible ring (WCAG 2.4.11 / 1.4.11) on both read and unread rows.
// 2. Bulk drafts and plan export panels use the shared @ludy/ui Dialog primitive (no hand-rolled <Card role="dialog">).
// 3. Calendar chips (post, occasion, best-slot, note) enforce 44 px touch targets on phones / coarse pointers.
// 4. Review approve buttons name the concrete effect from the variant state across ReviewPanel, SocialBoard and BulkBar.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { setActiveLocale } from '../src/i18n/runtime.ts';
import { addDays, calendarGroups, calendarItems, dayId, startOfDay, type CalendarPost } from '../src/lib/social-calendar.ts';
import { approveVerbFor, type ReviewVerbVariant } from '../src/lib/social-review-verb.ts';

const client = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  client.current = new QC({ defaultOptions: { queries: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (o?: { input?: { undated?: boolean } }) => ({
            queryKey: o?.input?.undated ? [...path, 'undated'] : path,
            queryFn: () => Promise.reject(new Error('not fetched')),
          });
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: node([]),
    queryClient: client.current,
    errorMessage: (e: unknown) => String(e),
    fetchFile: () => Promise.reject(new Error('not fetched')),
    fetchStreamTicket: () => Promise.reject(new Error('not fetched')),
    fetchConversationImage: () => Promise.reject(new Error('not fetched')),
    uploadFiles: () => Promise.reject(new Error('not uploaded')),
    isStepUpRequired: () => false,
    isUnauthenticated: () => false,
    takeOrgLeftNotice: () => null,
  };
});

vi.mock('../src/lib/org-modules.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lib/org-modules.ts')>()),
  installedModules: () => ['social'],
}));

vi.mock('../src/lib/auth.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lib/auth.ts')>()),
  getConfig: () => ({ aiEnabled: true }),
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to: _to, params: _params, search: _search, ...rest }: { children?: ReactNode; to?: string; params?: unknown; search?: unknown } & Record<string, unknown>) => (
    <a {...rest}>{children}</a>
  ),
  useNavigate: () => () => undefined,
  useParams: () => ({ slug: 'hoa-mai' }),
  useSearch: () => ({}),
  useBlocker: () => ({ status: 'idle', proceed: () => undefined, reset: () => undefined }),
}));

vi.mock('@ludy/ui/components/dialog', () => ({
  Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) => (open ? <div data-slot="dialog">{children}</div> : null),
  DialogContent: ({
    children,
    closeLabel,
    showCloseButton: _s,
    initialFocus: _i,
    finalFocus: _f,
    ...rest
  }: { children?: ReactNode; closeLabel?: string; showCloseButton?: boolean; initialFocus?: unknown; finalFocus?: unknown } & Record<string, unknown>) => (
    <div role="dialog" aria-modal="true" data-slot="dialog-content" data-close-label={closeLabel} {...rest}>
      {children}
    </div>
  ),
  DialogHeader: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => (
    <div data-slot="dialog-header" {...rest}>
      {children}
    </div>
  ),
  DialogTitle: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => (
    <h2 data-slot="dialog-title" {...rest}>
      {children}
    </h2>
  ),
  DialogDescription: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => (
    <p data-slot="dialog-description" {...rest}>
      {children}
    </p>
  ),
  DialogFooter: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => (
    <div data-slot="dialog-footer" {...rest}>
      {children}
    </div>
  ),
  DialogClose: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => <button {...rest}>{children}</button>,
  DialogTrigger: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => <button {...rest}>{children}</button>,
}));

const { SocialNotificationsPage } = await import('../src/routes/social-notifications.tsx');
const { DraftsFromMediaPanel } = await import('../src/components/social-bulk-drafts.tsx');
const { PlanExportPanel } = await import('../src/components/social-plan-export.tsx');
const { Chip, SocialCalendar } = await import('../src/components/social-calendar.tsx');
const { NoteChip } = await import('../src/components/social-calendar-notes.tsx');
const { ReviewPanel } = await import('../src/routes/social-post.tsx');
const { SocialBoard } = await import('../src/components/social-board.tsx');
const { BulkBar } = await import('../src/components/social-bulk.tsx');

const render = (node: ReactNode, locale: 'vi' | 'en' = 'vi') => {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={client.current}>
      <I18nProvider>{node}</I18nProvider>
    </QueryClientProvider>,
  );
};

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const FUTURE = '2099-11-10T09:00:00.000Z';
const PAST = '2020-01-01T09:00:00.000Z';

describe('Social notifications focus ring (#8206)', () => {
  beforeEach(() => client.current.clear());

  it('adds the standard focus-visible ring alongside the tint on both unread and read rows', () => {
    client.current.setQueryData(['social', 'notifications', 'list'], {
      unread: 1,
      muted: [],
      mailOff: false,
      items: [
        {
          id: uuid(1),
          kind: 'decided',
          postId: uuid(10),
          postText: 'Bài khai trương',
          connectionId: null,
          channel: null,
          actorName: 'Minh',
          detail: { decision: 'approved' },
          createdAt: '2026-12-10T09:00:00.000Z',
          read: false,
        },
        {
          id: uuid(2),
          kind: 'decided',
          postId: uuid(11),
          postText: 'Bài ưu đãi cuối tuần',
          connectionId: null,
          channel: null,
          actorName: 'Lan',
          detail: { decision: 'approved' },
          createdAt: '2026-12-09T09:00:00.000Z',
          read: true,
        },
      ],
    });
    const html = render(<SocialNotificationsPage />);
    const rowButtons = html.match(/<button[^>]*data-testid="social-notification-row"[^>]*>/g) ?? [];
    expect(rowButtons).toHaveLength(2);
    for (const tag of rowButtons) {
      expect(tag).toContain('focus-visible:ring-3');
      expect(tag).toContain('focus-visible:ring-ring/50');
      expect(tag).toContain('focus-visible:ring-inset');
      expect(tag).toContain('focus-visible:bg-muted/50');
      expect(tag).toContain('focus-visible:outline-none');
    }
    expect(rowButtons[0]).toContain('bg-primary/5');
    expect(rowButtons[1]).not.toContain('bg-primary/5');
  });
});

describe('Social modal dialogs replace hand-rolled Card role="dialog" (#8206)', () => {
  beforeEach(() => client.current.clear());

  it('renders DraftsFromMediaPanel through shared @ludy/ui Dialog without Card role="dialog"', () => {
    const src = readFileSync(join(import.meta.dirname, '..', 'src', 'components', 'social-bulk-drafts.tsx'), 'utf8');
    expect(src).not.toContain('<Card');
    expect(src).not.toContain('role="dialog"');
    const html = render(
      <DraftsFromMediaPanel
        slug="hoa-mai"
        files={[{ fileId: uuid(1), filename: 'banner.png', mime: 'image/png', sizeBytes: 1024, tags: [], createdAt: '2026-12-10T09:00:00.000Z', archivedAt: null } as never]}
        onClose={() => undefined}
        onCreated={() => undefined}
      />,
    );
    expect(html).toContain('data-testid="bulk-drafts-dialog"');
    expect(html).toContain('data-slot="dialog-content"');
    expect(html).toContain('data-slot="dialog-title"');
    expect(html).toContain('data-slot="dialog-description"');
    expect(html).toContain('data-slot="dialog-footer"');
    expect(html).toContain('data-close-label="Đóng"');
  });

  it('renders PlanExportPanel through shared @ludy/ui Dialog without Card role="dialog"', () => {
    const src = readFileSync(join(import.meta.dirname, '..', 'src', 'components', 'social-plan-export.tsx'), 'utf8');
    expect(src).not.toContain('<Card');
    expect(src).not.toContain('role="dialog"');
    const html = render(<PlanExportPanel slug="hoa-mai" month={new Date(2026, 10, 15)} onClose={() => undefined} />);
    expect(html).toContain('data-testid="plan-export-dialog"');
    expect(html).toContain('data-slot="dialog-content"');
    expect(html).toContain('data-slot="dialog-title"');
    expect(html).toContain('data-slot="dialog-description"');
    expect(html).toContain('data-slot="dialog-footer"');
    expect(html).toContain('data-close-label="Đóng"');
  });
});

describe('Social calendar chips meet 44 px touch targets on phones (#8206)', () => {
  beforeEach(() => client.current.clear());

  const makePost = (n: number, at: string) =>
    ({
      id: uuid(n),
      revision: 1,
      title: null,
      body: 'Bài lịch đăng',
      scheduledAt: at,
      labelIds: [],
      recurrence: null,
      recurrenceSourceId: null,
      assigneeUserId: null,
      dueAt: null,
      openComments: 0,
      variants: [
        {
          id: uuid(1000 + n),
          connectionId: uuid(1),
          provider: 'sandbox',
          status: 'scheduled',
          effectiveAt: at,
          queueSlotAt: null,
          queuePaused: false,
          error: null,
          effective: { body: 'Bài lịch đăng' },
        },
      ],
    }) as unknown as CalendarPost;

  it('gives post chips (link and picking button), occasion chips, best-slot buttons and note chips min-h-11 on coarse pointers and mobile', () => {
    const day = addDays(startOfDay(new Date()), 2);
    const at = new Date(day.getFullYear(), day.getMonth(), day.getDate(), 9).toISOString();
    const group = calendarGroups(calendarItems([makePost(1, at)]))[0];
    if (!group) throw new Error('expected group');
    const names = new Map([[uuid(1), 'Fanpage']]);

    const pickedChip = render(
      <Chip
        group={group}
        slug="hoa-mai"
        names={names}
        draggable={false}
        picked={false}
        onToggle={() => undefined}
        onDragStart={() => undefined}
        onDragEnd={() => undefined}
        onPlan={null}
        menu="changeDate"
      />,
    );
    expect(pickedChip).toContain('pointer-coarse:min-h-11');
    expect(pickedChip).toContain('max-md:min-h-11');

    const linkChip = render(
      <Chip
        group={group}
        slug="hoa-mai"
        names={names}
        draggable={false}
        picked={null}
        onToggle={() => undefined}
        onDragStart={() => undefined}
        onDragEnd={() => undefined}
        onPlan={() => undefined}
        menu="changeDate"
      />,
    );
    expect(linkChip).toContain('pointer-coarse:min-h-11');
    expect(linkChip).toContain('max-md:min-h-11');

    // Render month containing Tet 2027 (2027-02-06) to exercise OccasionChip.
    client.current.setQueryData(['social', 'posts', 'list'], []);
    const febHtml = render(
      <SocialCalendar slug="hoa-mai" names={names} canDecide canWrite period={{ view: 'month', date: '2027-02-01' }} onPeriod={() => undefined} />,
    );
    const occasionTag = /<button[^>]*data-testid="occasion-chip"[^>]*>/.exec(febHtml)?.[0];
    expect(occasionTag).toBeDefined();
    expect(occasionTag).toContain('pointer-coarse:min-h-11');
    expect(occasionTag).toContain('max-md:min-h-11');

    // Render week view with a best-slot suggestion to exercise BestSlotChip.
    const nextWed = (() => {
      const d = addDays(startOfDay(new Date()), 7);
      return addDays(d, (3 - d.getDay() + 7) % 7);
    })();
    const pastWed = (weeksBack: number, hour: number) => {
      const d = addDays(startOfDay(new Date()), -7 * weeksBack);
      const wed = addDays(d, -((d.getDay() - 3 + 7) % 7));
      return new Date(wed.getFullYear(), wed.getMonth(), wed.getDate(), hour).toISOString();
    };
    client.current.setQueryData(
      ['social', 'metrics', 'summary'],
      [
        { connectionId: uuid(1), publishedAt: pastWed(2, 10), metrics: { reactions: 50 } },
        { connectionId: uuid(1), publishedAt: pastWed(3, 10), metrics: { reactions: 50 } },
        { connectionId: uuid(1), publishedAt: pastWed(4, 10), metrics: { reactions: 50 } },
        { connectionId: uuid(1), publishedAt: pastWed(2, 15), metrics: { reactions: 5 } },
        { connectionId: uuid(1), publishedAt: pastWed(3, 16), metrics: { reactions: 5 } },
      ],
    );
    const weekHtml = render(
      <SocialCalendar
        slug="hoa-mai"
        names={names}
        canDecide
        canWrite
        filters={{ connectionId: uuid(1) }}
        period={{ view: 'week', date: dayId(nextWed) }}
        onPeriod={() => undefined}
      />,
    );
    const bestSlotTag = /<button[^>]*data-testid="best-slot"[^>]*>/.exec(weekHtml)?.[0];
    expect(bestSlotTag).toBeDefined();
    expect(bestSlotTag).toContain('pointer-coarse:min-h-11');
    expect(bestSlotTag).toContain('max-md:min-h-11');

    const noteHtml = render(
      <NoteChip note={{ id: uuid(9), title: 'Mở bán', startsOn: '2027-02-01', endsOn: '2027-02-01', color: 'blue' } as never} onOpen={() => undefined} />,
    );
    expect(noteHtml).toContain('pointer-coarse:min-h-11');
    expect(noteHtml).toContain('max-md:min-h-11');
  });
});

describe('Effect-naming Social review verbs (#8206)', () => {
  beforeEach(() => client.current.clear());

  const variant = (overrides: Partial<ReviewVerbVariant> = {}): ReviewVerbVariant => ({
    status: 'in_review',
    effectiveAt: null,
    error: null,
    review: { required: 1, approvedBy: [], client: false, clientVerdict: null },
    ...overrides,
  });

  it('derives the exact approval effect from variant review and reschedule state', () => {
    expect(approveVerbFor([variant()])).toBe('ready');
    expect(approveVerbFor([variant({ review: { required: 2, approvedBy: [], client: false, clientVerdict: null } })])).toBe('step');
    expect(approveVerbFor([variant({ review: { required: 2, approvedBy: ['u-1'], client: false, clientVerdict: null } })])).toBe('ready');
    expect(approveVerbFor([variant({ review: { required: 1, approvedBy: [], client: true, clientVerdict: null } })])).toBe('client');
    expect(approveVerbFor([variant({ review: { required: 1, approvedBy: [], client: true, clientVerdict: 'approved' } })])).toBe('ready');
    expect(
      approveVerbFor([variant({ effectiveAt: FUTURE, error: { code: 'POLICY_RAISED', action: 'reschedule' } })], { nowMs: Date.parse('2026-12-12T00:00:00.000Z') }),
    ).toBe('schedule');
    // Past schedule time or archived post does not auto-reschedule.
    expect(
      approveVerbFor([variant({ effectiveAt: PAST, error: { code: 'POLICY_RAISED', action: 'reschedule' } })], { nowMs: Date.parse('2026-12-12T00:00:00.000Z') }),
    ).toBe('ready');
    expect(
      approveVerbFor([variant({ effectiveAt: FUTURE, error: { code: 'POLICY_RAISED', action: 'reschedule' } })], { archived: true, nowMs: Date.parse('2026-12-12T00:00:00.000Z') }),
    ).toBe('ready');
    // Mixed effects across channels fall back to 'mixed'.
    expect(
      approveVerbFor([
        variant(),
        variant({ review: { required: 1, approvedBy: [], client: true, clientVerdict: null } }),
      ]),
    ).toBe('mixed');
  });

  it('replaces bare "Duyệt" / "Approve" in vi.ts and en.ts catalogs', () => {
    expect(viMessages.social.approve).not.toBe('Duyệt');
    expect(viMessages.social.bulk.action.approve).not.toBe('Duyệt');
    expect(viMessages.social.board.move.approve).not.toBe('Duyệt');
    expect(enMessages.social.approve).not.toBe('Approve');
    expect(enMessages.social.bulk.action.approve).not.toBe('Approve');
    expect(enMessages.social.board.move.approve).not.toBe('Approve');
    expect(viMessages.social.approveVerb).toEqual({
      ready: 'Duyệt để lên lịch',
      schedule: 'Duyệt và lên lịch',
      client: 'Duyệt và chờ khách',
      step: 'Duyệt bước này',
      mixed: 'Duyệt bài',
    });
    expect(enMessages.social.approveVerb).toEqual({
      ready: 'Approve for scheduling',
      schedule: 'Approve and schedule',
      client: 'Approve for client',
      step: 'Approve this step',
      mixed: 'Approve post',
    });
  });

  it('renders the effect-naming verb on ReviewPanel, SocialBoard and BulkBar in Vietnamese and English', () => {
    client.current.setQueryData(['me', 'get'], { userId: 'u-reviewer' });
    const fullVariant = (id: number, overrides: Partial<ReviewVerbVariant> = {}) => ({
      id: uuid(id),
      connectionId: uuid(1),
      provider: 'sandbox',
      status: 'in_review',
      revision: 1,
      contentHash: `sha256:${'a'.repeat(64)}`,
      effectiveAt: overrides.effectiveAt ?? null,
      queueSlotAt: null,
      queuePaused: false,
      error: overrides.error ?? null,
      effective: { body: 'Nội dung mẫu', title: null, linkUrl: null },
      overrides: { body: null, title: null, linkUrl: null },
      media: [],
      settings: {},
      bannedWords: [],
      bannedWordsStatus: 'checked',
      duplicateOf: null,
      checklist: [],
      review: overrides.review ?? { required: 1, approvedBy: [], fourEyes: false, client: false, clientVerdict: null },
    });
    const makeReviewPost = (variants: ReturnType<typeof fullVariant>[]) => ({
      id: uuid(500),
      authorUserId: 'u-writer',
      archivedAt: null,
      title: null,
      body: 'Bài cần duyệt',
      scheduledAt: null,
      timeZone: 'Asia/Ho_Chi_Minh',
      labelIds: [],
      dueAt: null,
      assigneeUserId: null,
      openComments: 0,
      variants,
    });
    const names = new Map([[uuid(1), 'Fanpage']]);

    // ReviewPanel: standard, client, policy reschedule, multi-step
    const readyHtml = render(<ReviewPanel post={makeReviewPost([fullVariant(1)]) as never} names={names} onDone={() => undefined} />);
    expect(readyHtml).toContain('Duyệt để lên lịch');
    const clientHtml = render(
      <ReviewPanel post={makeReviewPost([fullVariant(2, { review: { required: 1, approvedBy: [], client: true, clientVerdict: null } })]) as never} names={names} onDone={() => undefined} />,
    );
    expect(clientHtml).toContain('Duyệt và chờ khách');
    const scheduleHtml = render(
      <ReviewPanel post={makeReviewPost([fullVariant(3, { effectiveAt: FUTURE, error: { code: 'POLICY_RAISED', action: 'reschedule' } })]) as never} names={names} onDone={() => undefined} />,
    );
    expect(scheduleHtml).toContain('Duyệt và lên lịch');
    const stepHtmlEn = render(
      <ReviewPanel post={makeReviewPost([fullVariant(4, { review: { required: 2, approvedBy: [], client: false, clientVerdict: null } })]) as never} names={names} onDone={() => undefined} />,
      'en',
    );
    expect(stepHtmlEn).toContain('Approve this step');

    // SocialBoard card move button names the effect
    const boardHtml = render(
      <SocialBoard
        posts={[makeReviewPost([fullVariant(5, { review: { required: 1, approvedBy: [], client: true, clientVerdict: null } })]) as never]}
        slug="hoa-mai"
        names={names}
        labels={[]}
        canWrite
        canDecide
      />,
    );
    expect(boardHtml).toContain('Duyệt và chờ khách');

    // BulkBar approve action names the effect
    const bulkHtml = render(
      <BulkBar
        posts={[makeReviewPost([fullVariant(6, { effectiveAt: FUTURE, error: { code: 'POLICY_RAISED', action: 'reschedule' } })]) as never]}
        actions={['approve']}
        canDecide
        excerptOf={() => 'Bài cần duyệt'}
        channelName={() => 'Fanpage'}
        onClear={() => undefined}
      />,
    );
    expect(bulkHtml).toContain('Duyệt và lên lịch');
  });
});
