// SPDX-License-Identifier: AGPL-3.0-only
// UI rendering, accessibility, and bilingual copy tests for eSign Slice 7c-2 (#6022):
// CeremonyCommentsTrigger, CeremonyCommentsDrawer, EnvelopeCommentsCard, RevisionEnvelopeDialog,
// thread grouping helpers, and EN/VI message parity.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viCatalog } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import type { SignEnvelopeCommentRecord, SignPublicCommentItem } from '@ludy/kernel-contract';

vi.mock('@ludy/ui/components/dialog', async () => {
  const { createElement } = await import('react');
  const wrap =
    (tag: string) =>
    ({ children, ...rest }: { children?: ReactNode | undefined } & Record<string, unknown>) =>
      createElement(
        tag,
        typeof rest['data-testid'] === 'string' ? { 'data-testid': rest['data-testid'] } : null,
        children,
      );
  return {
    Dialog: wrap('div'),
    DialogClose: wrap('button'),
    DialogContent: wrap('div'),
    DialogDescription: wrap('p'),
    DialogFooter: wrap('div'),
    DialogHeader: wrap('div'),
    DialogTitle: wrap('h2'),
  };
});

vi.mock('@ludy/ui/components/sheet', async () => {
  const { createElement } = await import('react');
  const wrap =
    (tag: string) =>
    ({ children, ...rest }: { children?: ReactNode | undefined } & Record<string, unknown>) =>
      createElement(
        tag,
        typeof rest['data-testid'] === 'string' ? { 'data-testid': rest['data-testid'] } : null,
        children,
      );
  return {
    Sheet: wrap('div'),
    SheetBody: wrap('div'),
    SheetContent: wrap('div'),
    SheetDescription: wrap('p'),
    SheetFooter: wrap('div'),
    SheetHeader: wrap('div'),
    SheetTitle: wrap('h2'),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  return {
    orpc: { ai: { meter: { queryOptions: () => ({ queryKey: ['ai', 'meter'], queryFn: () => Promise.reject(new Error('not fetched')) }) } } },
    queryClient: new QC(),
    client: {},
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
    apiFetch: vi.fn(),
    fetchFile: vi.fn(),
    uploadFiles: vi.fn(),
  };
});

const { CeremonyCommentsTrigger, CeremonyCommentsDrawer, groupSignPublicCommentThreads } = await import(
  '../src/components/sign/ceremony-comments-drawer.tsx'
);
const { EnvelopeCommentsCard, groupEnvelopeCommentThreads } = await import(
  '../src/components/sign/envelope-comments-card.tsx'
);
const { RevisionEnvelopeDialog } = await import('../src/components/sign/revision-envelope-dialog.tsx');

function renderLocale(locale: 'en' | 'vi', node: ReactNode, qc = new QueryClient()): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('eSign Slice 7c-2 Clause Q&A & Revision UI (#6022)', () => {
  it('keeps EN and VI sign.comments, sign.revision, and sign.followup.kinds.revision keys aligned', () => {
    expect(en.sign.followup.kinds.revision).toBeTruthy();
    expect(viCatalog.sign.followup.kinds.revision).toBeTruthy();
    expect(Object.keys(en.sign.comments.statuses).sort()).toEqual(
      Object.keys(viCatalog.sign.comments.statuses).sort(),
    );
    expect(Object.keys(en.sign.comments.public).sort()).toEqual(
      Object.keys(viCatalog.sign.comments.public).sort(),
    );
    expect(Object.keys(en.sign.comments.internal).sort()).toEqual(
      Object.keys(viCatalog.sign.comments.internal).sort(),
    );
    expect(Object.keys(en.sign.revision).sort()).toEqual(Object.keys(viCatalog.sign.revision).sort());
  });

  it('groups public signer threads cleanly and renders mobile-friendly 44px CeremonyCommentsDrawer', () => {
    const rootId = '01900000-0000-7000-8000-000000000011';
    const replyId = '01900000-0000-7000-8000-000000000012';
    const items: SignPublicCommentItem[] = [
      {
        id: rootId,
        parentCommentId: null,
        documentId: null,
        docIndex: 1,
        pageNumber: 3,
        quoteExcerpt: 'Thanh toan trong 15 ngay',
        authorType: 'signer',
        authorLabel: 'Nguyen Van A',
        body: 'Co the doi thanh 30 ngay khong?',
        status: 'answered',
        tainted: true,
        createdAt: '2026-12-02T00:00:00Z',
        resolvedAt: null,
      },
      {
        id: replyId,
        parentCommentId: rootId,
        documentId: null,
        docIndex: 1,
        pageNumber: 3,
        quoteExcerpt: null,
        authorType: 'member',
        authorLabel: 'Ben gui',
        body: 'Dong y doi thanh 30 ngay.',
        status: 'open',
        tainted: false,
        createdAt: '2026-12-02T00:05:00Z',
        resolvedAt: null,
      },
    ];
    const grouped = groupSignPublicCommentThreads(items);
    expect(grouped).toHaveLength(1);
    expect(grouped[0]?.replies).toHaveLength(1);

    const triggerHtml = renderLocale(
      'vi',
      <CeremonyCommentsTrigger count={1} open={false} onToggle={vi.fn()} />,
    );
    expect(triggerHtml).toContain('data-testid="ceremony-comments-trigger"');
    expect(triggerHtml).toContain('Hỏi đáp điều khoản');
    expect(triggerHtml).toContain('min-h-11');

    const drawerHtml = renderLocale(
      'vi',
      <CeremonyCommentsDrawer
        open
        onOpenChange={vi.fn()}
        comments={items}
        activeDocIndex={1}
        activeDocTitle="Hop dong dich vu"
        activePageNumber={3}
        submitting={false}
        submitError={null}
        onSubmitComment={vi.fn(async () => true)}
      />,
    );
    expect(drawerHtml).toContain('data-testid="ceremony-comments-drawer"');
    expect(drawerHtml).toContain('Co the doi thanh 30 ngay khong?');
    expect(drawerHtml).toContain('Dong y doi thanh 30 ngay.');
    expect(drawerHtml).toContain('min-h-11');
  });

  it('renders EnvelopeCommentsCard with Vy draft reply trigger, manual reply, resolve, and RevisionEnvelopeDialog', () => {
    const qc = new QueryClient();
    const envId = '01900000-0000-7000-8000-000000000020';
    const rootId = '01900000-0000-7000-8000-000000000021';
    const records: SignEnvelopeCommentRecord[] = [
      {
        id: rootId,
        envelopeId: envId,
        signerId: '01900000-0000-7000-8000-000000000030',
        signerName: 'Tran Thi B',
        signerRoleLabel: 'Ben B',
        parentCommentId: null,
        documentId: null,
        docIndex: 1,
        pageNumber: 2,
        quoteExcerpt: 'Dieu 4. Bao hanh',
        authorType: 'signer',
        authorUserId: null,
        authorLabel: 'Tran Thi B',
        body: 'Thoi gian bao hanh la bao lau?',
        tainted: true,
        status: 'open',
        canReply: true,
        resolvedBy: null,
        resolvedAt: null,
        createdAt: '2026-12-02T00:00:00Z',
        updatedAt: '2026-12-02T00:00:00Z',
      },
    ];
    expect(groupEnvelopeCommentThreads(records)).toHaveLength(1);
    qc.setQueryData(['sign', 'comments', envId], { comments: records });

    const cardHtml = renderLocale(
      'vi',
      <EnvelopeCommentsCard envelopeId={envId} canWrite onJumpToPage={vi.fn()} />,
      qc,
    );
    expect(cardHtml).toContain('data-testid="envelope-comments-card"');
    expect(cardHtml).toContain('Tran Thi B');
    expect(cardHtml).toContain('Thoi gian bao hanh la bao lau?');
    expect(cardHtml).toContain(`data-testid="envelope-comment-vy-draft-${rootId}"`);
    expect(cardHtml).toContain(`data-testid="envelope-comment-resolve-${rootId}"`);
    expect(cardHtml).toContain(`data-testid="envelope-comment-reply-submit-${rootId}"`);

    const aiOffQc = new QueryClient();
    aiOffQc.setQueryData(['sign', 'comments', envId], { comments: records });
    aiOffQc.setQueryData(['ai', 'meter'], { aiOn: false, state: 'none', percent: null, scope: null, resetAt: null });
    const aiOffCardHtml = renderLocale(
      'vi',
      <EnvelopeCommentsCard envelopeId={envId} canWrite onJumpToPage={vi.fn()} />,
      aiOffQc,
    );
    const vyBtn = new RegExp(`<button(?=[^>]*data-testid="envelope-comment-vy-draft-${rootId}")[^>]*>`).exec(aiOffCardHtml)?.[0] ?? '';
    expect(vyBtn).toContain('aria-disabled="true"');
    expect(vyBtn).toContain('data-ai-blocked="off"');
    const resolveBtn = new RegExp(`<button(?=[^>]*data-testid="envelope-comment-resolve-${rootId}")[^>]*>`).exec(aiOffCardHtml)?.[0] ?? '';
    expect(resolveBtn).not.toContain('aria-disabled');

    const staleQc = new QueryClient();
    staleQc.setQueryData(['sign', 'comments', envId], {
      comments: records.map((r) => ({ ...r, canReply: false })),
    });
    const staleCardHtml = renderLocale(
      'vi',
      <EnvelopeCommentsCard envelopeId={envId} canWrite onJumpToPage={vi.fn()} />,
      staleQc,
    );
    expect(staleCardHtml).not.toContain(`data-testid="envelope-comment-vy-draft-${rootId}"`);
    expect(staleCardHtml).not.toContain(`data-testid="envelope-comment-reply-submit-${rootId}"`);
    expect(staleCardHtml).toContain(`data-testid="envelope-comment-resolve-${rootId}"`);

    const dialogHtmlVi = renderLocale(
      'vi',
      <RevisionEnvelopeDialog
        parentEnvelopeId={envId}
        parentTitle="Hop dong khung 2026"
        parentCanVoid
        onClose={vi.fn()}
        onCreated={vi.fn()}
      />,
    );
    expect(dialogHtmlVi).toContain('Tạo bản nháp sửa đổi có theo dõi');
    expect(dialogHtmlVi).toContain('data-testid="revision-void-parent-checkbox"');
    expect(dialogHtmlVi).toContain('data-testid="revision-submit-btn"');
  });
});
