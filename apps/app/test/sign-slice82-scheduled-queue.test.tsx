// SPDX-License-Identifier: AGPL-3.0-only
// Unit and SSR tests for eSign Slice 82 (#8586): scheduled-send dispatch queue on the Action needed tab.
// - Chronological filtering and sorting of scheduled drafts (soonest first, ties by id, safe cap, cut-off flag)
// - Vietnam time countdown and deadline formatting, Vy deterministic next business-hours slot (including right before 08:30/13:30 ICT)
// - Single and batch reschedule slot validation against earliest selected expiry
// - Sequential per-envelope command runner, version tracking, error mapping, and explicit batch selection + 5-title confirm preview
// - Copy-only VI/EN Zalo heads-up messages, link/URL sentence stripping on Vy drafts, and hr_contract/meeting_minutes confidentiality
// - SignScheduledQueueView and SignScheduledQueuePanel SSR (collapsed by default, empty-on-mount live region, viewer zero-action-button gate, i18n parity)
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi as vitest } from 'vitest';
import { zSignEnvelopeSendInput } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { validateSendLaterSlot } from '../src/lib/sign-send-later.ts';
import {
  SCHEDULED_CONFIRM_TITLE_LIMIT,
  SCHEDULED_QUEUE_PAGE_SIZE,
  SCHEDULED_QUEUE_SOURCE_LIMIT,
  buildScheduledHeadsUp,
  buildScheduledQueue,
  composeVyScheduledHeadsUp,
  earliestScheduledExpiryOf,
  formatScheduledVnExpiry,
  isConfidentialScheduledAiRefusal,
  isConfidentialScheduledSource,
  runPerScheduledEnvelope,
  scheduledArrivalNote,
  scheduledConfirmTitles,
  scheduledExpectedVersion,
  scheduledQueueErrorKey,
  scheduledQueueTruncated,
  scheduledTimeUntil,
  selectedScheduledIds,
  stripScheduledLinkSentences,
  suggestNextBusinessHoursSlot,
  toggleAllScheduledSelection,
  toggleScheduledSelection,
  validateScheduledRescheduleSlot,
  type ScheduledEnvelopeSource,
  type ScheduledQueueRow,
} from '../src/lib/sign-scheduled-queue.ts';

vitest.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement: h } = await import('react');
  return {
    ...(await importOriginal<object>()),
    Link: ({
      children,
      to,
      params: _params,
      ...rest
    }: Record<string, unknown> & { children?: ReactNode; to: string }) => h('a', { href: to, ...rest }, children),
  };
});

vitest.mock('../src/lib/api-base.ts', () => ({
  serverOrigin: () => 'http://localhost:8080',
  apiUrl: (path: string) => path,
  apiFetch: vitest.fn(),
  apiErrorFromResponse: vitest.fn(),
  retryWhileBusy: vitest.fn(),
  getCurrentOrg: () => 'demo',
}));

vitest.mock('../src/lib/api.ts', async () => {
  const { QueryClient: Client } = await import('@tanstack/react-query');
  return {
    queryClient: new Client({ defaultOptions: { queries: { retry: false } } }),
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
    getCurrentOrg: () => 'demo',
    orpc: {
      ai: {
        meter: {
          queryOptions: () => ({ queryKey: ['ai', 'meter', 'sign'], queryFn: () => Promise.resolve(undefined) }),
        },
      },
    },
  };
});

const { listEnvelopesMock } = vitest.hoisted(() => ({
  listEnvelopesMock: vitest.fn(() => new Promise(() => undefined)),
}));

vitest.mock('../src/lib/sign-api.ts', () => ({
  signApi: {
    listEnvelopes: listEnvelopesMock,
    scheduleEnvelopeSend: vitest.fn(),
    cancelEnvelopeScheduledSend: vitest.fn(),
    sendEnvelope: vitest.fn(),
  },
}));

vitest.mock('../src/components/ai-action-button.tsx', async () => {
  const { createElement: h } = await import('react');
  return {
    AiActionButton: ({
      children,
      aiModule: _aiModule,
      blockedReason: _blockedReason,
      blockedReasonId: _blockedReasonId,
      ...rest
    }: Record<string, unknown> & { children?: ReactNode }) => h('button', { type: 'button', ...rest }, children),
  };
});

import {
  SignScheduledQueuePanel,
  SignScheduledQueueView,
} from '../src/components/sign/sign-scheduled-queue-panel.tsx';

// Sunday 2026-12-13 21:00 Vietnam time (14:00 UTC): evening preparation for weekday business hours.
const NOW_MS = Date.parse('2026-12-13T14:00:00Z');
const MINUTE = 60_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const DASHES = /[\u2013\u2014]/;

function uid(n: number): string {
  return `01950000-0000-7000-8000-${String(n).padStart(12, '0')}`;
}

function inHours(hours: number): string {
  return new Date(NOW_MS + hours * HOUR).toISOString();
}

function makeSource(
  n: number,
  overrides: Partial<ScheduledEnvelopeSource> = {},
): ScheduledEnvelopeSource {
  return {
    id: uid(n),
    title: `Hợp đồng dịch vụ ${String(n)}`,
    status: 'draft',
    sourceKind: 'standalone',
    scheduledSendAt: inHours(12),
    expiresAt: inHours(120),
    version: 2,
    createdBy: uid(500),
    signerSummary: { total: 1, signed: 0, waitingForMe: false },
    recipients: [{ displayName: `Chị Lan ${String(n)}`, signerRole: 'signer' }],
    ...overrides,
  };
}

function makeRow(overrides: Partial<ScheduledQueueRow> = {}): ScheduledQueueRow {
  const scheduledSendAt = '2026-12-14T02:00:00Z'; // 09:00 ICT, 14/12/2026
  const scheduledAtMs = Date.parse(scheduledSendAt);
  return {
    envelopeId: uid(90),
    title: 'Hợp đồng thiết kế logo',
    sourceKind: 'standalone',
    scheduledSendAt,
    scheduledAtMs,
    msUntilSend: scheduledAtMs - NOW_MS,
    expiresAt: '2026-12-20T10:00:00Z',
    version: 3,
    createdBy: uid(500),
    recipientCount: 1,
    recipients: [{ name: 'Chị Lan', role: 'signer' }],
    confidential: false,
    ...overrides,
  };
}

function renderWith(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  return renderToStaticMarkup(
    <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
      {node}
    </IntlProvider>,
  );
}

describe('scheduled queue: chronological filter, cap, and truncation', () => {
  it('keeps bounded constants aligned with the draft list API', () => {
    expect(SCHEDULED_QUEUE_SOURCE_LIMIT).toBe(100);
    expect(SCHEDULED_QUEUE_PAGE_SIZE).toBe(5);
    expect(SCHEDULED_CONFIRM_TITLE_LIMIT).toBe(5);
  });

  it('filters to drafts with valid scheduledSendAt, deduplicates, sorts soonest first, and caps safely', () => {
    const items: ScheduledEnvelopeSource[] = [
      makeSource(12, { scheduledSendAt: inHours(24) }),
      makeSource(10, { scheduledSendAt: inHours(11) }),
      // Duplicate envelope id ignored
      makeSource(10, { scheduledSendAt: inHours(40) }),
      // Tie in scheduledSendAt broken by envelope id
      makeSource(11, { scheduledSendAt: inHours(11) }),
      // Unscheduled draft skipped
      makeSource(13, { scheduledSendAt: null }),
      // Sent / voided / invalid date skipped
      makeSource(14, { status: 'sent', scheduledSendAt: inHours(5) }),
      makeSource(15, { status: 'voided', scheduledSendAt: inHours(5) }),
      makeSource(16, { scheduledSendAt: 'not-a-date' }),
      // Confidential HR contract marked confidential
      makeSource(9, { scheduledSendAt: inHours(3), sourceKind: 'hr_contract', title: '  HĐLĐ\u2014Thử việc  ' }),
    ];

    const queue = buildScheduledQueue({ items, nowMs: NOW_MS });
    expect(queue.rows.map((r) => r.envelopeId)).toEqual([uid(9), uid(10), uid(11), uid(12)]);
    expect(queue.rows[0]?.confidential).toBe(true);
    expect(queue.rows[0]?.title).toBe('HĐLĐ-Thử việc');
    expect(queue.rows[1]?.confidential).toBe(false);

    const capped = buildScheduledQueue({ items, nowMs: NOW_MS, maxRows: 2 });
    expect(capped.rows.map((r) => r.envelopeId)).toEqual([uid(9), uid(10)]);
    expect(buildScheduledQueue({ items: null, nowMs: NOW_MS }).rows).toEqual([]);
  });

  it('detects truncated draft pages via hasMore or totalCount', () => {
    expect(scheduledQueueTruncated({ items: [1, 2], hasMore: true, totalCount: 2 })).toBe(true);
    expect(scheduledQueueTruncated({ items: [1, 2], hasMore: false, totalCount: 5 })).toBe(true);
    expect(scheduledQueueTruncated({ items: [1, 2], hasMore: false, totalCount: 2 })).toBe(false);
    expect(scheduledQueueTruncated(null)).toBe(false);
  });
});

describe('scheduled queue: Vietnam time display, Vy business-hours slot, and reschedule bounds', () => {
  it('computes countdown buckets and Vietnam expiry text', () => {
    expect(scheduledTimeUntil(0)).toEqual({ unit: 'dueNow' });
    expect(scheduledTimeUntil(-5 * MINUTE)).toEqual({ unit: 'dueNow' });
    expect(scheduledTimeUntil(25 * MINUTE)).toEqual({ unit: 'minutes', value: 25 });
    expect(scheduledTimeUntil(8 * HOUR + 10 * MINUTE)).toEqual({ unit: 'hours', value: 8 });
    expect(scheduledTimeUntil(72 * HOUR)).toEqual({ unit: 'days', value: 3 });
    expect(formatScheduledVnExpiry('2026-12-20T10:00:00Z')).toBe('17:00 20/12/2026');
    expect(formatScheduledVnExpiry('bad-date')).toBe('bad-date');
  });

  it('suggests a valid next Vietnam business-hours slot even 1 minute before 08:30 ICT', () => {
    // Sunday evening 21:00 ICT -> Monday 08:30 ICT
    const sundayPreset = suggestNextBusinessHoursSlot(NOW_MS);
    expect(sundayPreset?.ictDateInput).toBe('2026-12-14');
    expect(sundayPreset?.ictTimeInput).toBe('08:30');
    expect(
      validateSendLaterSlot(
        sundayPreset!.ictDateInput,
        sundayPreset!.ictTimeInput,
        NOW_MS,
        null,
      ).ok,
    ).toBe(true);

    // Monday 08:29 ICT (01:29 UTC): raw 08:30 would be only 1 min away (< 2 min lead), so helper advances safely
    const monday0829Ms = Date.parse('2026-12-14T01:29:00Z');
    const nearBoundary = suggestNextBusinessHoursSlot(monday0829Ms);
    expect(nearBoundary).not.toBeNull();
    expect(
      validateSendLaterSlot(
        nearBoundary!.ictDateInput,
        nearBoundary!.ictTimeInput,
        monday0829Ms,
        null,
      ).ok,
    ).toBe(true);
  });

  it('validates reschedule slots against the earliest expiry across selected rows', () => {
    const rows = [
      { expiresAt: null },
      { expiresAt: new Date(NOW_MS + 10 * DAY).toISOString() },
      { expiresAt: new Date(NOW_MS + 2 * DAY).toISOString() },
    ];
    expect(earliestScheduledExpiryOf(rows)).toBe(rows[2]!.expiresAt);
    expect(validateScheduledRescheduleSlot('2026-12-16', '09:00', NOW_MS, rows)).toEqual({
      ok: false,
      error: 'after_expiry',
    });
    const ok = validateScheduledRescheduleSlot('2026-12-14', '09:00', NOW_MS, rows);
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.sendAtIso).toBe('2026-12-14T09:00:00+07:00');
    }
  });
});

describe('scheduled queue: sequential runner, errors, versions, and batch selection', () => {
  it('maps server refusal codes and tracks newer expectedVersion', () => {
    expect(scheduledExpectedVersion(2, undefined)).toBe(2);
    expect(scheduledExpectedVersion(2, 4)).toBe(4);
    expect(scheduledExpectedVersion(5, 3)).toBe(5);
    expect(scheduledExpectedVersion(undefined, undefined)).toBeUndefined();

    expect(scheduledQueueErrorKey({ code: 'SIGN_VERSION_CONFLICT' })).toBe('versionConflict');
    expect(scheduledQueueErrorKey({ code: 'SIGN_ENVELOPE_NOT_DRAFT' })).toBe('notDraft');
    expect(scheduledQueueErrorKey({ code: 'SIGN_ENVELOPE_NOT_FOUND' })).toBe('notFound');
    expect(scheduledQueueErrorKey({ code: 'SIGN_FORBIDDEN' })).toBe('forbidden');
    expect(scheduledQueueErrorKey({ code: 'FORBIDDEN' })).toBe('forbidden');
    expect(scheduledQueueErrorKey({ code: 'SIGN_SCHEDULE_TOO_SOON' })).toBe('scheduleTooSoon');
    expect(scheduledQueueErrorKey({ code: 'SIGN_SCHEDULE_TOO_FAR' })).toBe('scheduleTooFar');
    expect(scheduledQueueErrorKey({ code: 'SIGN_SCHEDULE_AFTER_EXPIRY' })).toBe('scheduleAfterExpiry');
    expect(scheduledQueueErrorKey({ code: 'SIGN_SCHEDULE_UNSUPPORTED_SOURCE' })).toBe('unsupportedSource');
    expect(scheduledQueueErrorKey({ code: 'SIGN_DOCUMENT_NOT_INSPECTED' })).toBe('notInspected');
    expect(scheduledQueueErrorKey({ code: 'SIGN_NO_SIGNERS' })).toBe('noSigners');
    expect(scheduledQueueErrorKey({ code: 'SIGN_SIGNATURE_FIELD_REQUIRED' })).toBe('signatureFieldRequired');
    expect(scheduledQueueErrorKey({ code: 'SIGN_APPROVAL_NOT_APPROVED' })).toBe('approvalNotApproved');
    expect(scheduledQueueErrorKey({ code: 'SIGN_APPROVAL_STALE' })).toBe('approvalStale');
    expect(scheduledQueueErrorKey({ code: 'SIGN_APPROVAL_THRESHOLD_REQUIRED' })).toBe('approvalThresholdRequired');
    expect(scheduledQueueErrorKey({ code: 'SIGN_ENVELOPE_EXPIRED' })).toBe('expired');
    expect(scheduledQueueErrorKey({ code: 'UNKNOWN_ERR' })).toBeNull();
    expect(scheduledQueueErrorKey(null)).toBeNull();

    expect(isConfidentialScheduledAiRefusal({ code: 'SIGN_CONFIDENTIAL_AI_DRAFT_FORBIDDEN' })).toBe(true);
    expect(isConfidentialScheduledAiRefusal({ code: 'SIGN_FORBIDDEN' })).toBe(false);
  });

  it('validates zSignEnvelopeSendInput for ordinary draft send and queue Send now preconditions (#8638)', () => {
    const plain = zSignEnvelopeSendInput.parse({ envelopeId: uid(1) });
    expect(plain).toEqual({ envelopeId: uid(1) });

    const guarded = zSignEnvelopeSendInput.parse({
      envelopeId: uid(2),
      expectedVersion: 4,
      expectedScheduledSendAt: '2026-12-14T09:00:00+07:00',
      requireScheduledSend: true,
    });
    expect(guarded.expectedVersion).toBe(4);
    expect(guarded.expectedScheduledSendAt).toBe('2026-12-14T09:00:00+07:00');
    expect(guarded.requireScheduledSend).toBe(true);

    expect(zSignEnvelopeSendInput.safeParse({ envelopeId: uid(2), expectedVersion: 0 }).success).toBe(false);
    expect(
      zSignEnvelopeSendInput.safeParse({
        envelopeId: uid(2),
        expectedScheduledSendAt: '2026-12-14 09:00:00',
      }).success,
    ).toBe(false);
    expect(zSignEnvelopeSendInput.safeParse({ envelopeId: uid(2), extra: true }).success).toBe(false);
  });

  it('runs per-envelope commands sequentially without aborting after a failure', async () => {
    const seen: string[] = [];
    let active = 0;
    let maxActive = 0;
    const outcomes = await runPerScheduledEnvelope(
      [uid(1), uid(2), uid(3), uid(1)],
      async (id) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        seen.push(id);
        await Promise.resolve();
        active -= 1;
        if (id === uid(2)) throw { code: 'SIGN_APPROVAL_STALE' };
        return { version: 4 };
      },
    );
    expect(seen).toEqual([uid(1), uid(2), uid(3)]);
    expect(maxActive).toBe(1);
    expect(outcomes[uid(1)]).toEqual({ ok: true, value: { version: 4 } });
    expect(outcomes[uid(2)]).toEqual({ ok: false, error: { code: 'SIGN_APPROVAL_STALE' } });
    expect(outcomes[uid(3)]).toEqual({ ok: true, value: { version: 4 } });
  });

  it('manages explicit batch selection and caps confirmation titles at 5 + overflow', () => {
    const rows = Array.from({ length: 7 }, (_, i) => ({ envelopeId: uid(i + 1) }));
    let sel: ReadonlySet<string> = new Set();
    sel = toggleScheduledSelection(sel, uid(3));
    sel = toggleScheduledSelection(sel, uid(1));
    expect(selectedScheduledIds(sel, rows)).toEqual([uid(1), uid(3)]);
    expect(selectedScheduledIds(new Set([uid(99), uid(2)]), rows)).toEqual([uid(2)]);

    const all = toggleAllScheduledSelection(new Set(), rows.map((r) => r.envelopeId));
    expect(all.size).toBe(7);
    expect(toggleAllScheduledSelection(all, rows.map((r) => r.envelopeId)).size).toBe(0);

    const preview = scheduledConfirmTitles(
      rows.map((r) => r.envelopeId),
      (id) => (id === uid(2) ? '   ' : `Contract ${id.slice(-2)}`),
      'Untitled',
    );
    expect(preview.items).toHaveLength(5);
    expect(preview.items[1]?.title).toBe('Untitled');
    expect(preview.more).toBe(2);
  });
});

describe('scheduled queue: copy-only Zalo heads-up and confidentiality', () => {
  it('blocks hr_contract and meeting_minutes and strips link/URL sentences from Vy drafts', () => {
    expect(isConfidentialScheduledSource('hr_contract')).toBe(true);
    expect(isConfidentialScheduledSource('meeting_minutes')).toBe(true);
    expect(isConfidentialScheduledSource('standalone')).toBe(false);

    const row = makeRow();
    const viMsg = buildScheduledHeadsUp(row, 'vi');
    const enMsg = buildScheduledHeadsUp(row, 'en');
    expect(viMsg).toContain('09:00 ICT, 14/12/2026');
    expect(enMsg).toContain('2026-12-14 09:00 ICT');
    for (const msg of [viMsg, enMsg]) {
      expect(msg).not.toMatch(DASHES);
      expect(msg).not.toMatch(/https?:\/\/|www\./);
    }

    const hrRow = makeRow({ sourceKind: 'hr_contract', confidential: true });
    expect(buildScheduledHeadsUp(hrRow, 'vi')).toBe('');
    expect(composeVyScheduledHeadsUp('Chào chị Lan.', hrRow, 'vi')).toBe('');

    expect(
      stripScheduledLinkSentences(
        'Chào chị Lan\u2014bên em chuẩn bị gửi hợp đồng. Chị bấm vào đường link bên dưới hoặc mở https://example.test/sign nhé. Cảm ơn chị!',
      ),
    ).toBe('Chào chị Lan, bên em chuẩn bị gửi hợp đồng. Cảm ơn chị!');

    const composed = composeVyScheduledHeadsUp(
      'Chào chị Lan, bên em sắp gửi hợp đồng thiết kế. Vui lòng nhấn nút ký bên dưới.',
      row,
      'vi',
    );
    expect(composed).toBe(
      `Chào chị Lan, bên em sắp gửi hợp đồng thiết kế.\n\n${scheduledArrivalNote(row, 'vi')}`,
    );
    expect(composeVyScheduledHeadsUp('Open https://example.test to sign.', row, 'en')).toBe(
      buildScheduledHeadsUp(row, 'en'),
    );
  });
});

describe('SignScheduledQueueView & SignScheduledQueuePanel SSR and i18n parity', () => {
  const queue = buildScheduledQueue({
    items: [
      makeSource(21, { scheduledSendAt: inHours(20), expiresAt: null }),
      makeSource(20, { scheduledSendAt: inHours(4) }),
    ],
    nowMs: NOW_MS,
  });

  it('renders chronological rows, Vietnam times, empty-on-mount live summary, 44px targets, and writer controls', () => {
    const html = renderWith(
      <SignScheduledQueueView
        queue={queue}
        slug="demo"
        canManageRow={(r) => r.envelopeId === uid(20)}
        onReschedule={() => undefined}
        onCancelSchedule={() => undefined}
        onSendNow={() => undefined}
        selection={new Set([uid(20)])}
        onToggleSelect={() => undefined}
        onToggleAll={() => undefined}
        nowMs={NOW_MS}
      />,
    );

    // Chronological order: uid(20) (4h) appears before uid(21) (20h)
    expect(html.indexOf(`sign-scheduled-row-${uid(20)}`)).toBeLessThan(
      html.indexOf(`sign-scheduled-row-${uid(21)}`),
    );
    expect(html).toContain('01:00 ICT, 14/12/2026');
    expect(html).toContain('Còn 4 giờ');
    // Persistent live region mounts empty when lastRun is null
    expect(html).toMatch(/data-testid="sign-scheduled-run-summary"><\/div>/);
    // Creator/admin gets row actions on uid(20); non-creator sees manageNotAllowed on uid(21)
    expect(html).toContain(`sign-scheduled-reschedule-${uid(20)}`);
    expect(html).toContain(`sign-scheduled-cancel-${uid(20)}`);
    expect(html).toContain(`sign-scheduled-send-now-${uid(20)}`);
    expect(html).toContain(`sign-scheduled-compose-${uid(20)}`);
    expect(html).not.toContain(`sign-scheduled-reschedule-${uid(21)}`);
    expect(html).toContain(`sign-scheduled-manage-note-${uid(21)}`);
    expect(html).toContain('data-testid="sign-scheduled-batch"');
    expect(html).not.toMatch(/\stitle="/);
    const buttons = html.match(/<button[^>]*>/g) ?? [];
    expect(buttons.length).toBeGreaterThanOrEqual(6);
    for (const button of buttons) {
      expect(button).toContain('min-h-11');
    }
  });

  it('renders read-only view for viewers with zero action buttons', () => {
    const html = renderWith(<SignScheduledQueueView queue={queue} slug="demo" nowMs={NOW_MS} />);
    expect(html).toContain(`sign-scheduled-row-${uid(20)}`);
    expect(html).not.toContain('<button');
    expect(html).not.toContain('sign-scheduled-batch');
    expect(html).not.toContain('sign-scheduled-reschedule-');
    expect(html).not.toContain('sign-scheduled-cancel-');
    expect(html).not.toContain('sign-scheduled-send-now-');
    expect(html).not.toContain('sign-scheduled-compose-');
  });

  it('renders run summary, pagination, empty, loading, error, truncated, and English states', () => {
    const withRun = renderWith(
      <SignScheduledQueueView
        queue={queue}
        lastRun={{
          action: 'sendNow',
          entries: [
            { envelopeId: uid(30), title: 'Hợp đồng A', ok: true, message: 'Đã gửi ngay tới người ký.' },
            { envelopeId: uid(31), title: 'Hợp đồng B', ok: false, message: 'Chưa thực hiện được: lỗi' },
          ],
        }}
      />,
    );
    expect(withRun).toContain('Gửi ngay: 1/2 hợp đồng thành công.');
    expect(withRun).toContain('Hợp đồng A: Đã gửi ngay tới người ký.');
    expect(withRun).toContain('Hợp đồng B: Chưa thực hiện được: lỗi');

    const many = buildScheduledQueue({
      items: Array.from({ length: 7 }, (_, i) => makeSource(40 + i, { scheduledSendAt: inHours(i + 1) })),
      nowMs: NOW_MS,
    });
    const paged = renderWith(<SignScheduledQueueView queue={many} onShowMore={() => undefined} />);
    expect(paged.match(/data-testid="sign-scheduled-row-/g)).toHaveLength(5);
    expect(paged).toContain('data-testid="sign-scheduled-more"');

    const empty = buildScheduledQueue({ items: [], nowMs: NOW_MS });
    expect(renderWith(<SignScheduledQueueView queue={empty} />)).toContain('data-testid="sign-scheduled-empty"');
    expect(renderWith(<SignScheduledQueueView queue={empty} isLoading />)).toContain(
      'data-testid="sign-scheduled-loading"',
    );
    expect(renderWith(<SignScheduledQueueView queue={empty} isError />)).toContain(
      'data-testid="sign-scheduled-error"',
    );
    expect(renderWith(<SignScheduledQueueView queue={queue} truncated />)).toContain(
      'data-testid="sign-scheduled-truncated"',
    );
    expect(renderWith(<SignScheduledQueueView queue={queue} nowMs={NOW_MS} />, 'en')).toContain(
      '2 contracts scheduled to send, soonest first.',
    );
  });

  it('mounts SignScheduledQueuePanel collapsed by default with zero list queries until opened', () => {
    listEnvelopesMock.mockClear();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const collapsedHtml = renderWith(
      <QueryClientProvider client={client}>
        <SignScheduledQueuePanel slug="demo" canWriteSign canAskVy canManageEnvelope={() => true} />
      </QueryClientProvider>,
    );
    expect(collapsedHtml).toContain('data-testid="sign-scheduled-panel"');
    expect(collapsedHtml).toContain('aria-expanded="false"');
    expect(collapsedHtml).not.toContain('sign-scheduled-view');
    expect(listEnvelopesMock).not.toHaveBeenCalled();

    const expandedHtml = renderWith(
      <QueryClientProvider client={client}>
        <SignScheduledQueuePanel
          slug="demo"
          canWriteSign
          canAskVy
          canManageEnvelope={() => true}
          defaultExpanded
        />
      </QueryClientProvider>,
    );
    expect(expandedHtml).toContain('aria-expanded="true"');
    expect(expandedHtml).toContain('data-testid="sign-scheduled-loading"');
  });

  it('keeps VI and EN scheduledQueue blocks in parity, dash-free, and placed right after sendLater', () => {
    const viBlock = vi.sign.scheduledQueue as Record<string, string>;
    const enBlock = en.sign.scheduledQueue as Record<string, string>;
    expect(Object.keys(viBlock).sort()).toEqual(Object.keys(enBlock).sort());
    for (const value of [...Object.values(viBlock), ...Object.values(enBlock)]) {
      expect(value).not.toMatch(DASHES);
      expect(value.trim().length).toBeGreaterThan(0);
    }
    const viSignKeys = Object.keys(vi.sign);
    const enSignKeys = Object.keys(en.sign);
    expect(viSignKeys.indexOf('scheduledQueue')).toBe(viSignKeys.indexOf('sendLater') + 1);
    expect(enSignKeys.indexOf('scheduledQueue')).toBe(enSignKeys.indexOf('sendLater') + 1);
  });
});
