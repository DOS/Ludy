// SPDX-License-Identifier: AGPL-3.0-only
// Unit, SSR accessibility, i18n parity, and #12657 org/session scope-fencing tests for
// Wave 48B (Slice 160, #12780): Multi-Envelope Batch Reminder Composer.
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi as vitest } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viCatalog } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import {
  SignSessionMismatchError,
  SignSessionUnverifiedError,
  type SignEnvelopeSummary,
} from '../src/lib/sign-api.ts';

vitest.mock('@ludy/ui/components/sheet', () => ({
  Sheet: ({ open = true, children }: { open?: boolean; children?: ReactNode }) =>
    open ? createElement('div', { 'data-mock': 'sheet' }, children) : null,
  SheetContent: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) =>
    createElement(
      'div',
      {
        'data-mock': 'sheet-content',
        'data-testid': rest['data-testid'],
        className: typeof rest.className === 'string' ? rest.className : undefined,
      },
      children,
    ),
  SheetHeader: ({ children }: { children?: ReactNode }) => createElement('header', null, children),
  SheetTitle: ({ children, className }: { children?: ReactNode; className?: string }) =>
    createElement('h1', { className }, children),
  SheetDescription: ({ children, className }: { children?: ReactNode; className?: string }) =>
    createElement('p', { className }, children),
  SheetBody: ({ children, className }: { children?: ReactNode; className?: string }) =>
    createElement('div', { 'data-mock': 'sheet-body', className }, children),
}));

vitest.mock('@tanstack/react-router', () => ({
  Link: ({
    children,
    className,
    'data-testid': testId,
  }: {
    children?: ReactNode;
    className?: string;
    'data-testid'?: string;
  }) => createElement('a', { href: '#envelope', className, 'data-testid': testId }, children),
}));

vitest.mock('../src/lib/api.ts', () => ({
  errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
  getCurrentOrg: () => 'demo-org',
  orpc: {},
}));

import {
  BatchReminderDrawer,
  buildBatchReminderChecklist,
  buildBatchReminderItems,
  buildBatchReminderMessage,
  computeDaysWaiting,
  dispatchScopedBatchEmailReminders,
  sanitizeBatchReminderText,
  shouldInvalidateBatchReminderSession,
  type BatchReminderDispatchResult,
} from '../src/components/sign/batch-reminder-drawer.tsx';

const NOW_MS = Date.parse('2026-12-25T10:00:00.000Z');

function makeEnvelope(overrides: Partial<SignEnvelopeSummary> & { id: string }): SignEnvelopeSummary {
  return {
    title: 'Hợp đồng cung cấp dịch vụ 2026',
    status: 'sent',
    routingMode: 'parallel',
    sourceKind: 'standalone',
    sourceId: null,
    sourceFileId: 'file-1',
    inspectStatus: 'passed',
    sealStatus: null,
    certificateCode: null,
    pageCount: 3,
    expiresAt: '2027-01-05T10:00:00.000Z',
    sentAt: '2026-12-20T09:00:00.000Z',
    completedAt: null,
    voidedAt: null,
    expiredAt: null,
    version: 1,
    createdBy: 'u-owner',
    createdAt: '2026-12-20T08:00:00.000Z',
    updatedAt: '2026-12-20T09:00:00.000Z',
    signerSummary: { total: 2, signed: 1, waitingForMe: false },
    recipients: [
      {
        displayName: 'Nguyễn Văn An',
        initials: 'NA',
        status: 'viewed',
        signerRole: 'signer',
        viewedAt: '2026-12-21T03:00:00.000Z',
        signedAt: null,
      },
      {
        displayName: 'Trần Thị Bình',
        initials: 'TB',
        status: 'signed',
        signerRole: 'signer',
        viewedAt: '2026-12-20T10:00:00.000Z',
        signedAt: '2026-12-20T10:15:00.000Z',
      },
    ],
    ...overrides,
  };
}

function renderDrawer(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  return renderToStaticMarkup(
    <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
      {node}
    </IntlProvider>,
  );
}

describe('Wave 48B BatchReminderComposer (#12780)', () => {
  it('neutralizes control characters, line breaks, and curly brace placeholders', () => {
    const dirty = '  Hợp đồng {tên}\r\n\u200B\t<script>\x07  2026  ';
    expect(sanitizeBatchReminderText(dirty)).toBe('Hợp đồng tên <script> 2026');
    expect(sanitizeBatchReminderText(null)).toBe('');
    expect(sanitizeBatchReminderText(undefined)).toBe('');
  });

  it('computes non-negative whole days waiting with safe fallbacks', () => {
    expect(computeDaysWaiting('2026-12-20T10:00:00.000Z', null, NOW_MS)).toBe(5);
    expect(computeDaysWaiting(null, '2026-12-22T09:00:00.000Z', NOW_MS)).toBe(3);
    expect(computeDaysWaiting('2026-12-25T05:00:00.000Z', null, NOW_MS)).toBe(0);
    expect(computeDaysWaiting('2026-12-28T10:00:00.000Z', null, NOW_MS)).toBe(0);
    expect(computeDaysWaiting('not-a-date', null, NOW_MS)).toBe(0);
    expect(computeDaysWaiting(null, null, NOW_MS)).toBe(0);
  });

  it('filters to sent/in_progress envelopes, deduplicates, computes expiry, and sorts longest-waiting first', () => {
    const sent5d = makeEnvelope({
      id: 'env-5d',
      title: 'HĐ thuê kho bãi',
      status: 'sent',
      sentAt: '2026-12-20T09:00:00.000Z',
    });
    const inProgress2dExpiring = makeEnvelope({
      id: 'env-2d',
      title: 'HĐ thiết kế nội thất',
      status: 'in_progress',
      sentAt: '2026-12-23T09:00:00.000Z',
      expiresAt: '2026-12-26T10:00:00.000Z',
      sourceKind: 'hr_contract',
    });
    const draft = makeEnvelope({ id: 'env-draft', status: 'draft' });
    const completed = makeEnvelope({ id: 'env-done', status: 'completed' });
    const voided = makeEnvelope({ id: 'env-void', status: 'voided' });

    const items = buildBatchReminderItems(
      [inProgress2dExpiring, draft, sent5d, sent5d, completed, voided],
      NOW_MS,
    );

    expect(items.map((item) => item.envelopeId)).toEqual(['env-5d', 'env-2d']);
    expect(items[0]!.daysWaiting).toBe(5);
    expect(items[0]!.isExpiringSoon).toBe(false);
    expect(items[0]!.pendingSigners).toHaveLength(1);
    expect(items[0]!.pendingSigners[0]!.displayName).toBe('Nguyễn Văn An');
    expect(items[1]!.daysWaiting).toBe(2);
    expect(items[1]!.isExpiringSoon).toBe(true);
    expect(items[1]!.isConfidential).toBe(true);
  });

  it('builds polite and urgent VI/EN Zalo/SMS messages with no em/en dashes and safe neutralization', () => {
    const [item] = buildBatchReminderItems(
      [
        makeEnvelope({
          id: 'env-1',
          title: 'Hợp đồng {bảo mật}\n2026',
          sentAt: '2026-12-21T09:00:00.000Z',
          recipients: [
            {
              displayName: 'Lê {Minh} Châu',
              initials: 'LC',
              status: 'pending',
              signerRole: 'signer',
            },
          ],
        }),
      ],
      NOW_MS,
    );

    const viPolite = buildBatchReminderMessage(item!, {
      tone: 'polite',
      locale: 'vi',
      senderOrgName: 'Công ty TNHH Minh An',
    });
    expect(viPolite).toContain('Kính gửi Lê Minh Châu,');
    expect(viPolite).toContain('"Hợp đồng bảo mật 2026"');
    expect(viPolite).toContain('đã gửi 4 ngày');
    expect(viPolite).toContain('từ Công ty TNHH Minh An');
    expect(viPolite).not.toMatch(/[{}—–]/);

    const viUrgent = buildBatchReminderMessage(item!, {
      tone: 'urgent',
      locale: 'vi',
      senderOrgName: 'Công ty TNHH Minh An',
    });
    expect(viUrgent).toContain('hoàn tất gấp');
    expect(viUrgent).not.toMatch(/[{}—–]/);

    const enPolite = buildBatchReminderMessage(item!, {
      tone: 'polite',
      locale: 'en',
      senderOrgName: 'Minh An Co.',
    });
    expect(enPolite).toContain('Hello Lê Minh Châu,');
    expect(enPolite).toContain('friendly reminder');
    expect(enPolite).toContain('waiting 4 days');
    expect(enPolite).toContain('from Minh An Co.');
    expect(enPolite).not.toMatch(/[{}—–]/);

    const enUrgent = buildBatchReminderMessage(item!, {
      tone: 'urgent',
      locale: 'en',
    });
    expect(enUrgent).toContain('Urgent reminder:');
    expect(enUrgent).toContain('completed today');
    expect(enUrgent).not.toMatch(/[{}—–]/);
  });

  it('formats combined Copy All checklist in VI and EN and returns empty string for empty input', () => {
    expect(buildBatchReminderChecklist([], { tone: 'polite', locale: 'vi' })).toBe('');

    const items = buildBatchReminderItems(
      [
        makeEnvelope({ id: 'env-a', title: 'HĐ A', sentAt: '2026-12-20T09:00:00.000Z' }),
        makeEnvelope({ id: 'env-b', title: 'HĐ B', sentAt: '2026-12-25T08:00:00.000Z' }),
      ],
      NOW_MS,
    );

    const viChecklist = buildBatchReminderChecklist(items, { tone: 'polite', locale: 'vi' });
    expect(viChecklist).toContain('Danh sách nhắc ký (2 tài liệu):');
    expect(viChecklist).toContain('1. "HĐ A" | Chờ ký: Nguyễn Văn An | chờ 5 ngày');
    expect(viChecklist).toContain('2. "HĐ B" | Chờ ký: Nguyễn Văn An | gửi hôm nay');

    const enChecklist = buildBatchReminderChecklist(items, { tone: 'urgent', locale: 'en' });
    expect(enChecklist).toContain('Signature reminder checklist (2 documents):');
    expect(enChecklist).toContain('1. "HĐ A" | Pending: Nguyễn Văn An | 5 days waiting');
    expect(enChecklist).toContain('2. "HĐ B" | Pending: Nguyễn Văn An | sent today');

    // Confidential (hr_contract, meeting_minutes) and expired envelopes are strictly excluded from checklists.
    const confidentialItems = buildBatchReminderItems(
      [
        makeEnvelope({ id: 'env-hr', title: 'HĐ Lao động mật', sourceKind: 'hr_contract' }),
        makeEnvelope({ id: 'env-mm', title: 'Biên bản họp HĐQT', sourceKind: 'meeting_minutes' }),
        makeEnvelope({ id: 'env-exp', title: 'HĐ quá hạn', expiresAt: '2026-12-20T00:00:00.000Z' }),
      ],
      NOW_MS,
    );
    expect(buildBatchReminderChecklist(confidentialItems, { tone: 'polite', locale: 'vi' })).toBe('');
  });

  it('pins orgSlug and expectedSessionId on every scoped email reminder call and handles link-only envelopes', async () => {
    const getCalls: Array<[string, string | null | undefined, string | null | undefined]> = [];
    const remindCalls: Array<[string, string | undefined, string | null | undefined, string | null | undefined]> = [];

    const summary = await dispatchScopedBatchEmailReminders({
      envelopeIds: ['env-email', 'env-mixed', 'env-link-only'],
      targetSlug: 'org-alpha',
      expectedSessionId: 'sess-123',
      isScopeCurrent: () => true,
      getEnvelope: async (id, orgSlug, expectedSessionId) => {
        getCalls.push([id, orgSlug, expectedSessionId]);
        if (id === 'env-email') {
          return {
            signers: [
              { id: 's1', signerRole: 'signer', status: 'pending', deliveryMode: 'email', email: 'a@example.com' },
            ],
          };
        }
        if (id === 'env-mixed') {
          return {
            signers: [
              { id: 's2', signerRole: 'signer', status: 'viewed', deliveryMode: 'email', email: 'b@example.com' },
              { id: 's3', signerRole: 'signer', status: 'pending', deliveryMode: 'link', email: null },
            ],
          };
        }
        return {
          signers: [
            { id: 's4', signerRole: 'signer', status: 'pending', deliveryMode: 'link', email: null },
          ],
        };
      },
      remindEnvelope: async (id, signerId, _opts, orgSlug, expectedSessionId) => {
        remindCalls.push([id, signerId, orgSlug, expectedSessionId]);
      },
    });

    expect(summary.aborted).toBe(false);
    expect(summary.sentCount).toBe(2);
    expect(summary.skippedCount).toBe(1);
    expect(summary.errorCount).toBe(0);
    expect(getCalls).toEqual([
      ['env-email', 'org-alpha', 'sess-123'],
      ['env-mixed', 'org-alpha', 'sess-123'],
      ['env-link-only', 'org-alpha', 'sess-123'],
    ]);
    expect(remindCalls).toEqual([
      ['env-email', undefined, 'org-alpha', 'sess-123'],
      ['env-mixed', 's2', 'org-alpha', 'sess-123'],
    ]);
  });

  it('aborts remaining email reminders mid-flight when org/session/drawer scope changes (#12657)', async () => {
    let scopeCurrent = true;
    const remindCalls: string[] = [];
    const updates: BatchReminderDispatchResult[] = [];

    const summary = await dispatchScopedBatchEmailReminders({
      envelopeIds: ['env-1', 'env-2', 'env-3'],
      targetSlug: 'org-alpha',
      expectedSessionId: 'sess-alpha',
      isScopeCurrent: () => scopeCurrent,
      getEnvelope: async (id) => {
        if (id === 'env-2') {
          // Simulate user switching org or closing drawer while getEnvelope for env-2 is in-flight.
          scopeCurrent = false;
        }
        return {
          signers: [
            { id: `s-${id}`, signerRole: 'signer', status: 'pending', deliveryMode: 'email', email: 'u@example.com' },
          ],
        };
      },
      remindEnvelope: async (id) => {
        remindCalls.push(id);
      },
      onItemUpdate: (r) => updates.push(r),
    });

    expect(summary.aborted).toBe(true);
    expect(summary.sentCount).toBe(1);
    expect(summary.abortedCount).toBe(2);
    expect(remindCalls).toEqual(['env-1']);
    expect(updates.some((u) => u.envelopeId === 'env-2' && u.status === 'aborted')).toBe(true);
    expect(updates.some((u) => u.envelopeId === 'env-3' && u.status === 'aborted')).toBe(true);
  });

  it('aborts immediately on SignSessionMismatchError and SignSessionUnverifiedError without cross-org writes', async () => {
    const calledIds: string[] = [];
    const mismatchSummary = await dispatchScopedBatchEmailReminders({
      envelopeIds: ['env-1', 'env-2'],
      targetSlug: 'org-alpha',
      expectedSessionId: 'sess-alpha',
      isScopeCurrent: () => true,
      getEnvelope: async (id) => {
        calledIds.push(id);
        throw new SignSessionMismatchError();
      },
      remindEnvelope: async () => {
        throw new Error('should not be called');
      },
    });

    expect(mismatchSummary.aborted).toBe(true);
    expect(mismatchSummary.abortedBySessionError).toBe(true);
    expect(mismatchSummary.abortedCount).toBe(2);
    expect(calledIds).toEqual(['env-1']);

    const unverifiedSummary = await dispatchScopedBatchEmailReminders({
      envelopeIds: ['env-1', 'env-2'],
      targetSlug: 'org-alpha',
      expectedSessionId: 'sess-alpha',
      isScopeCurrent: () => true,
      getEnvelope: async () => ({
        signers: [
          { id: 's1', signerRole: 'signer', status: 'pending', deliveryMode: 'email', email: 'u@example.com' },
        ],
      }),
      remindEnvelope: async () => {
        throw new SignSessionUnverifiedError();
      },
    });

    expect(unverifiedSummary.aborted).toBe(true);
    expect(unverifiedSummary.abortedBySessionError).toBe(true);
    expect(unverifiedSummary.abortedCount).toBe(2);
  });

  it('preserves remindedSignerCount when aborting mid-envelope after partial signer sends', async () => {
    let scopeCurrent = true;
    const summary = await dispatchScopedBatchEmailReminders({
      envelopeIds: ['env-partial', 'env-next'],
      targetSlug: 'org-alpha',
      expectedSessionId: 'sess-alpha',
      isScopeCurrent: () => scopeCurrent,
      getEnvelope: async () => ({
        signers: [
          { id: 's1', signerRole: 'signer', status: 'pending', deliveryMode: 'email', email: 's1@example.com' },
          { id: 's2', signerRole: 'signer', status: 'pending', deliveryMode: 'email', email: 's2@example.com' },
          { id: 's3', signerRole: 'signer', status: 'pending', deliveryMode: 'link', email: null },
        ],
      }),
      remindEnvelope: async (_id, signerId) => {
        if (signerId === 's1') {
          scopeCurrent = false;
        }
      },
    });

    expect(summary.aborted).toBe(true);
    expect(summary.results).toEqual([
      { envelopeId: 'env-partial', status: 'aborted', remindedSignerCount: 1 },
      { envelopeId: 'env-next', status: 'aborted', remindedSignerCount: 0 },
    ]);
  });

  it('handles SIGN_REMIND_RATE_LIMITED accurately for all-limited vs partly-limited mixed envelopes', async () => {
    const rateLimited = Object.assign(new Error('SIGN_REMIND_RATE_LIMITED'), {
      code: 'SIGN_REMIND_RATE_LIMITED',
    });

    const allLimited = await dispatchScopedBatchEmailReminders({
      envelopeIds: ['env-all-limited'],
      targetSlug: 'org-alpha',
      expectedSessionId: 'sess-alpha',
      isScopeCurrent: () => true,
      getEnvelope: async () => ({
        signers: [
          { id: 's1', signerRole: 'signer', status: 'pending', deliveryMode: 'email', email: 's1@example.com' },
          { id: 's2', signerRole: 'signer', status: 'pending', deliveryMode: 'link', email: null },
        ],
      }),
      remindEnvelope: async () => {
        throw rateLimited;
      },
    });
    expect(allLimited.errorCount).toBe(1);
    expect(allLimited.sentCount).toBe(0);
    expect(allLimited.results[0]).toEqual({
      envelopeId: 'env-all-limited',
      status: 'error',
      remindedSignerCount: 0,
      errorMessage: 'SIGN_REMIND_RATE_LIMITED',
    });

    const partlyLimited = await dispatchScopedBatchEmailReminders({
      envelopeIds: ['env-partly-limited'],
      targetSlug: 'org-alpha',
      expectedSessionId: 'sess-alpha',
      isScopeCurrent: () => true,
      getEnvelope: async () => ({
        signers: [
          { id: 's1', signerRole: 'signer', status: 'pending', deliveryMode: 'email', email: 's1@example.com' },
          { id: 's2', signerRole: 'signer', status: 'pending', deliveryMode: 'email', email: 's2@example.com' },
          { id: 's3', signerRole: 'signer', status: 'pending', deliveryMode: 'link', email: null },
        ],
      }),
      remindEnvelope: async (_id, signerId) => {
        if (signerId === 's1') throw rateLimited;
      },
    });
    expect(partlyLimited.sentCount).toBe(1);
    expect(partlyLimited.errorCount).toBe(0);
    expect(partlyLimited.results[0]).toEqual({
      envelopeId: 'env-partly-limited',
      status: 'sent',
      remindedSignerCount: 1,
    });
  });

  it('ignores same-session SIGNED_IN / TOKEN_REFRESHED events and invalidates only on real session loss or switch', () => {
    expect(shouldInvalidateBatchReminderSession('SIGNED_IN', 'sess-1', undefined)).toBe(false);
    expect(shouldInvalidateBatchReminderSession('SIGNED_IN', 'sess-1', 'sess-1')).toBe(false);
    expect(shouldInvalidateBatchReminderSession('TOKEN_REFRESHED', 'sess-1', 'sess-1')).toBe(false);
    expect(shouldInvalidateBatchReminderSession('SIGNED_OUT', 'sess-1', 'sess-1')).toBe(true);
    expect(shouldInvalidateBatchReminderSession('SIGNED_IN', 'sess-2', 'sess-1')).toBe(true);
    expect(shouldInvalidateBatchReminderSession('SIGNED_IN', null, 'sess-1')).toBe(true);
    expect(shouldInvalidateBatchReminderSession('SIGNED_IN', 'sess-2', null)).toBe(true);
  });

  it('renders responsive drawer markup in VI and EN with min-h-11 targets, overflow-wrap, and viewer gating', () => {
    const envelopes = [
      makeEnvelope({ id: 'env-1', title: 'Hợp đồng dịch vụ dài không khoảng trắng_00001', sentAt: '2026-12-20T09:00:00.000Z' }),
      makeEnvelope({ id: 'env-2', title: 'Phụ lục gia hạn Q1/2027', status: 'in_progress', sentAt: '2026-12-25T07:00:00.000Z' }),
    ];

    const viHtml = renderDrawer(
      <BatchReminderDrawer
        open
        onOpenChange={() => {}}
        envelopes={envelopes}
        slug="demo-org"
        orgName="Công ty Minh An"
        canWriteSign
        nowMs={NOW_MS}
      />,
      'vi',
    );
    expect(viHtml).toContain('data-testid="sign-batch-reminder-drawer"');
    expect(viHtml).toContain('Soạn nhắc ký hàng loạt');
    expect(viHtml).toContain('Thủ công, không dùng AI');
    expect(viHtml).toContain('min-h-11');
    expect(viHtml).toContain('[overflow-wrap:anywhere]');
    expect(viHtml).toContain('data-testid="sign-batch-reminder-copy-all-btn"');
    expect(viHtml).toContain('data-testid="sign-batch-reminder-send-all-email-btn"');
    expect(viHtml).toContain('data-testid="sign-batch-reminder-preview-env-1"');
    expect(viHtml).toContain('Chờ 5 ngày');
    expect(viHtml).toContain('Gửi hôm nay');

    const enUrgentViewerHtml = renderDrawer(
      <BatchReminderDrawer
        open
        onOpenChange={() => {}}
        envelopes={envelopes}
        slug="demo-org"
        canWriteSign={false}
        initialTone="urgent"
        nowMs={NOW_MS}
      />,
      'en',
    );
    expect(enUrgentViewerHtml).toContain('Batch signature reminder composer');
    expect(enUrgentViewerHtml).toContain('Urgent reminder:');
    expect(enUrgentViewerHtml).not.toContain('sign-batch-reminder-send-all-email-btn');
    expect(enUrgentViewerHtml).not.toContain('sign-batch-reminder-send-email-env-1');

    // Default canWriteSign is fail-closed (false), and per-envelope canSendEmail gates restricted envelopes.
    const defaultClosedHtml = renderDrawer(
      <BatchReminderDrawer
        open
        onOpenChange={() => {}}
        envelopes={envelopes}
        slug="demo-org"
        nowMs={NOW_MS}
      />,
      'vi',
    );
    expect(defaultClosedHtml).not.toContain('sign-batch-reminder-send-all-email-btn');

    const partialAuthHtml = renderDrawer(
      <BatchReminderDrawer
        open
        onOpenChange={() => {}}
        envelopes={envelopes}
        slug="demo-org"
        canWriteSign
        canSendEmail={(id) => id === 'env-1'}
        nowMs={NOW_MS}
      />,
      'vi',
    );
    expect(partialAuthHtml).toContain('sign-batch-reminder-send-email-env-1');
    expect(partialAuthHtml).not.toContain('sign-batch-reminder-send-email-env-2');
    expect(partialAuthHtml).toContain('Gửi email nhắc ký (1)');

    // Expired envelopes are excluded from Copy All and Send Email actions.
    const withExpiredHtml = renderDrawer(
      <BatchReminderDrawer
        open
        onOpenChange={() => {}}
        envelopes={[
          envelopes[0]!,
          makeEnvelope({
            id: 'env-expired',
            title: 'HĐ đã hết hạn',
            expiresAt: '2026-12-24T00:00:00.000Z',
          }),
        ]}
        slug="demo-org"
        canWriteSign
        nowMs={NOW_MS}
      />,
      'vi',
    );
    expect(withExpiredHtml).toContain('Đã hết hạn');
    expect(withExpiredHtml).toContain('Chép tất cả (1)');
    expect(withExpiredHtml).toContain('Gửi email nhắc ký (1)');
    expect(withExpiredHtml).not.toContain('sign-batch-reminder-copy-env-expired');
    expect(withExpiredHtml).not.toContain('sign-batch-reminder-send-email-env-expired');

    // Confidential envelopes (hr_contract, meeting_minutes) hide Zalo preview/copy but allow authorized email reminders.
    const withConfidentialHtml = renderDrawer(
      <BatchReminderDrawer
        open
        onOpenChange={() => {}}
        envelopes={[
          makeEnvelope({ id: 'env-hr', title: 'HĐ Lao động', sourceKind: 'hr_contract' }),
          makeEnvelope({ id: 'env-mm', title: 'Biên bản họp', sourceKind: 'meeting_minutes' }),
        ]}
        slug="demo-org"
        canWriteSign
        nowMs={NOW_MS}
      />,
      'vi',
    );
    expect(withConfidentialHtml).toContain('data-testid="sign-batch-reminder-confidential-env-hr"');
    expect(withConfidentialHtml).toContain('data-testid="sign-batch-reminder-confidential-env-mm"');
    expect(withConfidentialHtml).not.toContain('sign-batch-reminder-preview-env-hr');
    expect(withConfidentialHtml).not.toContain('sign-batch-reminder-copy-env-hr');
    expect(withConfidentialHtml).not.toContain('sign-batch-reminder-copy-all-btn');
    expect(withConfidentialHtml).toContain('sign-batch-reminder-send-email-env-hr');
    expect(withConfidentialHtml).toContain('Gửi email nhắc ký (2)');

    const emptyHtml = renderDrawer(
      <BatchReminderDrawer
        open
        onOpenChange={() => {}}
        envelopes={[makeEnvelope({ id: 'env-done', status: 'completed' })]}
        slug="demo-org"
        nowMs={NOW_MS}
      />,
      'vi',
    );
    expect(emptyHtml).toContain('data-testid="sign-batch-reminder-empty"');
  });

  it('maintains exact EN/VI i18n key parity, <= 140 char limit, and zero em/en dashes', () => {
    const enKeys = Object.keys(en.sign.batchReminder).sort();
    const viKeys = Object.keys(viCatalog.sign.batchReminder).sort();
    expect(viKeys).toEqual(enKeys);

    for (const key of enKeys) {
      const enVal = en.sign.batchReminder[key as keyof typeof en.sign.batchReminder];
      const viVal = viCatalog.sign.batchReminder[key as keyof typeof viCatalog.sign.batchReminder];
      expect(enVal.length, `en.sign.batchReminder.${key} exceeds 140 chars`).toBeGreaterThan(0);
      expect(enVal.length, `en.sign.batchReminder.${key} exceeds 140 chars`).toBeLessThanOrEqual(140);
      expect(viVal.length, `vi.sign.batchReminder.${key} exceeds 140 chars`).toBeGreaterThan(0);
      expect(viVal.length, `vi.sign.batchReminder.${key} exceeds 140 chars`).toBeLessThanOrEqual(140);
      expect(enVal, `en.sign.batchReminder.${key} contains em/en dash`).not.toMatch(/[—–]/);
      expect(viVal, `vi.sign.batchReminder.${key} contains em/en dash`).not.toMatch(/[—–]/);
    }
  });
});
