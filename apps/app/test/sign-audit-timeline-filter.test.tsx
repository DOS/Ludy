// SPDX-License-Identifier: AGPL-3.0-only
// Unit, bilingual SSR, zero-secret, and mounted DOM tests for Wave 41B (Slice 123)
// Audit Timeline Category Filter Chips & 1-Click Clean Summary Copy (#12291).
import { act, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SignAuditTimelinePanel } from '../src/components/sign/SignAuditTimelinePanel.tsx';
import {
  categorizeAuditEvent,
  computeAuditTimelineCounts,
  filterAuditTimeline,
  formatAuditTimelineSummary,
  formatSealedShaShortCode,
  isExpiryExtendedAuditEvent,
  sanitizeAuditSummaryText,
  type SignAuditTimelineEvent,
} from '../src/features/sign/audit-timeline-filter.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const SAMPLE_SEALED_SHA = 'a1b2c3d4e5f60718293a4b5c6d7e8f9011223344556677889900aabbccddeeff';

const SAMPLE_EVENTS: readonly SignAuditTimelineEvent[] = [
  {
    id: 'ev-1',
    seq: 1,
    eventType: 'envelope_created',
    actorType: 'member',
    actorLabel: 'Minh Anh',
    occurredAt: '2026-12-20T01:00:00.000Z',
    payload: { rawSecretToken: 'tok_live_should_never_appear' },
  },
  {
    id: 'ev-2',
    seq: 2,
    eventType: 'signer_otp_verified',
    actorType: 'signer',
    actorLabel: 'Nguyen Van B',
    occurredAt: '2026-12-20T02:15:00.000Z',
    payload: { otp: '654321', pin: '9988', signingToken: 'sig_secret_999' },
  },
  {
    id: 'ev-3',
    seq: 3,
    eventType: 'comment_added',
    actorType: 'member',
    actorLabel: 'Ke toan Lan',
    occurredAt: '2026-12-20T02:30:00.000Z',
    payload: { body: 'Check clause 4.2' },
  },
  {
    id: 'ev-4',
    seq: 4,
    eventType: 'revision_created',
    actorType: 'member',
    actorLabel: 'Minh Anh',
    occurredAt: '2026-12-20T03:00:00.000Z',
    payload: {},
  },
  {
    id: 'ev-5',
    seq: 5,
    eventType: 'in_person_signed',
    actorType: 'signer',
    actorLabel: 'Nguyen Van B',
    hostUserId: 'usr-host-1',
    occurredAt: '2026-12-20T03:20:00.000Z',
    payload: {},
  },
  {
    id: 'ev-6',
    seq: 6,
    eventType: 'deposit_notice_recorded',
    actorType: 'signer',
    actorLabel: 'Nguyen Van B',
    occurredAt: '2026-12-20T03:35:00.000Z',
    payload: { amountVnd: '5000000' },
  },
  {
    id: 'ev-7',
    seq: 7,
    eventType: 'envelope_sealed',
    actorType: 'system',
    actorLabel: null,
    occurredAt: '2026-12-20T03:40:00.000Z',
    payload: {},
  },
];

function renderLocale(element: ReactElement, locale: 'vi' | 'en' = 'vi'): string {
  return renderToStaticMarkup(
    <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
      {element}
    </IntlProvider>,
  );
}

function byTestId(container: FakeDomNode, testId: string): FakeDomNode | null {
  return container.querySelector(`[data-testid="${testId}"]`);
}

function dispatchClick(node: FakeDomNode | null): void {
  expect(node).not.toBeNull();
  node!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

describe('audit-timeline-filter pure helpers (#12291)', () => {
  it('categorizes eSign audit events into deterministic operational buckets', () => {
    expect(categorizeAuditEvent('signer_otp_verified')).toBe('signing_otp');
    expect(categorizeAuditEvent('signer_signed')).toBe('signing_otp');
    expect(categorizeAuditEvent('in_person_signed')).toBe('signing_otp');
    expect(categorizeAuditEvent('signer_passcode_failed')).toBe('signing_otp');
    expect(categorizeAuditEvent('reminder_schedule_updated')).toBe('signing_otp');
    expect(categorizeAuditEvent('  SIGNER_VIEWED  ')).toBe('signing_otp');

    expect(categorizeAuditEvent('comment_added')).toBe('comments_revisions');
    expect(categorizeAuditEvent('comment_resolved')).toBe('comments_revisions');
    expect(categorizeAuditEvent('revision_created')).toBe('comments_revisions');
    expect(categorizeAuditEvent('approval_changes_requested')).toBe('comments_revisions');
    expect(categorizeAuditEvent('fields_set')).toBe('comments_revisions');

    expect(categorizeAuditEvent('deposit_notice_recorded')).toBe('payment_seal');
    expect(categorizeAuditEvent('envelope_completed')).toBe('payment_seal');
    expect(categorizeAuditEvent('envelope_sealed')).toBe('payment_seal');
    expect(categorizeAuditEvent('ca_completed')).toBe('payment_seal');

    expect(categorizeAuditEvent('envelope_created')).toBe('other');
    expect(categorizeAuditEvent('envelope_voided')).toBe('other');
    expect(categorizeAuditEvent('unknown_future_event')).toBe('other');
    expect(categorizeAuditEvent({ eventType: 'deposit_notice_recorded' })).toBe('payment_seal');
  });

  it('computes live per-category counts and filters without mutating source array', () => {
    const counts = computeAuditTimelineCounts(SAMPLE_EVENTS);
    expect(counts).toEqual({
      all: 7,
      signing_otp: 2,
      comments_revisions: 2,
      payment_seal: 2,
    });

    const allFiltered = filterAuditTimeline(SAMPLE_EVENTS, 'all');
    expect(allFiltered).toHaveLength(7);
    expect(allFiltered).not.toBe(SAMPLE_EVENTS);

    expect(filterAuditTimeline(SAMPLE_EVENTS, 'signing_otp').map((e) => e.seq)).toEqual([2, 5]);
    expect(filterAuditTimeline(SAMPLE_EVENTS, 'comments_revisions').map((e) => e.seq)).toEqual([3, 4]);
    expect(filterAuditTimeline(SAMPLE_EVENTS, 'payment_seal').map((e) => e.seq)).toEqual([6, 7]);
  });

  it('detects expiry_extended events stored under reminder_schedule_updated', () => {
    expect(
      isExpiryExtendedAuditEvent({
        eventType: 'reminder_schedule_updated',
        payload: { kind: 'expiry_extended' },
      }),
    ).toBe(true);
    expect(
      isExpiryExtendedAuditEvent({
        eventType: 'reminder_schedule_updated',
        payload: { kind: 'cadence_changed' },
      }),
    ).toBe(false);
    expect(
      isExpiryExtendedAuditEvent({
        eventType: 'signer_reminded',
        payload: { kind: 'expiry_extended' },
      }),
    ).toBe(false);
  });

  it('formats a chronological, secret-free VI summary with sealed SHA-256 short code when completed', () => {
    const reversed = [...SAMPLE_EVENTS].reverse();
    const summary = formatAuditTimelineSummary({
      envelopeTitle: 'Hop dong dich vu 2026',
      locale: 'vi',
      events: reversed,
      category: 'all',
      certificateCode: 'LUDY-CERT-2026-001',
      sealedSha256: SAMPLE_SEALED_SHA,
      envelopeStatus: 'completed',
    });

    expect(summary).toContain('Tóm tắt nhật ký kiểm toán: Hop dong dich vu 2026');
    expect(summary).toContain('Tổng số sự kiện: 7');
    expect(summary).toContain('Mã chứng thư: LUDY-CERT-2026-001');
    expect(summary).toContain('Mã niêm phong SHA-256 (rút gọn): a1b2c3d4e5f6');
    expect(summary).toContain('[Ký tại quầy]');
    expect(summary).not.toContain('\u2014');

    // Chronological order (#1 before #2 before #7)
    const idx1 = summary.indexOf('#1 |');
    const idx2 = summary.indexOf('#2 |');
    const idx7 = summary.indexOf('#7 |');
    expect(idx1).toBeGreaterThan(-1);
    expect(idx2).toBeGreaterThan(idx1);
    expect(idx7).toBeGreaterThan(idx2);

    // Zero raw payload secrets leaked
    expect(summary).not.toContain('tok_live_should_never_appear');
    expect(summary).not.toContain('654321');
    expect(summary).not.toContain('9988');
    expect(summary).not.toContain('sig_secret_999');
  });

  it('omits sealed SHA-256 short code when envelope is not completed and supports EN filtered summary', () => {
    const summary = formatAuditTimelineSummary({
      envelopeTitle: 'Service Agreement',
      locale: 'en',
      events: SAMPLE_EVENTS,
      category: 'payment_seal',
      sealedSha256: SAMPLE_SEALED_SHA,
      envelopeStatus: 'in_progress',
    });

    expect(summary).toContain('Audit Timeline Summary: Service Agreement');
    expect(summary).toContain('Filter: Payment & seal (2 events)');
    expect(summary).not.toContain('Sealed SHA-256');
    expect(summary).toContain('#6 |');
    expect(summary).toContain('#7 |');
    expect(summary).not.toContain('#2 |');
    expect(summary).not.toContain('\u2014');
  });

  it('sanitizes control characters and redacts accidental token/OTP/PIN fragments without corrupting Vietnamese battery titles', () => {
    expect(
      sanitizeAuditSummaryText(
        'Line1\nFake #99 | token=abc123 otp:654321 pin=1234 Bearer eyJabc /-/sign/secretTok /-/sign#fragTok /-/sign?in_person=1#kioskTok /-/sign/d#directTok',
      ),
    ).toBe(
      'Line1 Fake #99 | [REDACTED] [REDACTED] [REDACTED] [REDACTED] [REDACTED] [REDACTED] [REDACTED] [REDACTED]',
    );
    expect(sanitizeAuditSummaryText('Hợp đồng mua pin: Lithium 48V')).toBe('Hợp đồng mua pin: Lithium 48V');
    expect(formatSealedShaShortCode(SAMPLE_SEALED_SHA)).toBe('a1b2c3d4e5f6');
    expect(formatSealedShaShortCode('not-hex!')).toBeNull();
    expect(formatSealedShaShortCode(null)).toBeNull();
  });
});

describe('SignAuditTimelinePanel SSR and mounted DOM (#12291)', () => {
  let harness: ReturnType<typeof createScopedDomHarness> | null = null;

  afterEach(async () => {
    if (harness) {
      await harness.teardownScopedDom();
      harness = null;
    }
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('renders bilingual VI and EN filter chips with live counts, >=44px tap targets, and preserved event testids', () => {
    const specialEvents: readonly SignAuditTimelineEvent[] = [
      ...SAMPLE_EVENTS,
      {
        id: 'ev-8',
        seq: 8,
        eventType: 'reminder_schedule_updated',
        actorType: 'member',
        actorLabel: 'Minh Anh',
        occurredAt: '2026-12-20T04:00:00.000Z',
        payload: { kind: 'expiry_extended' },
      },
      {
        id: 'ev-9',
        seq: 9,
        eventType: 'signer_auto_reminded',
        actorType: 'system',
        actorLabel: null,
        occurredAt: '2026-12-20T04:30:00.000Z',
        payload: {},
      },
    ];

    const viHtml = renderLocale(
      <SignAuditTimelinePanel
        envelopeTitle="Hop dong dich vu"
        envelopeStatus="completed"
        sealedSha256={SAMPLE_SEALED_SHA}
        events={specialEvents}
      />,
      'vi',
    );
    expect(viHtml).toContain('Tất cả');
    expect(viHtml).toContain('Ký &amp; OTP');
    expect(viHtml).toContain('Góp ý &amp; sửa đổi');
    expect(viHtml).toContain('Thanh toán &amp; niêm phong');
    expect(viHtml).toContain('Sao chép tóm tắt lịch sử');
    expect(viHtml).toContain('min-h-11');
    expect(viHtml).toContain('data-testid="sign-event-label-expiry_extended"');
    expect(viHtml).toContain('data-testid="sign-event-label-signer_auto_reminded"');

    const enHtml = renderLocale(
      <SignAuditTimelinePanel
        envelopeTitle="Service Contract"
        envelopeStatus="completed"
        sealedSha256={SAMPLE_SEALED_SHA}
        events={specialEvents}
      />,
      'en',
    );
    expect(enHtml).toContain('All');
    expect(enHtml).toContain('Signing &amp; OTP');
    expect(enHtml).toContain('Comments &amp; revisions');
    expect(enHtml).toContain('Payment &amp; seal');
    expect(enHtml).toContain('Copy Clean Audit Timeline');
  });

  it('filters timeline rows interactively on chip click, supports empty-category reset, and copies clean summary', async () => {
    harness = createScopedDomHarness();
    const body = harness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);

    const copiedPayloads: string[] = [];
    const onCopyText = vi.fn(async (text: string) => {
      copiedPayloads.push(text);
      return true;
    });

    const eventsWithoutPayment: readonly SignAuditTimelineEvent[] = SAMPLE_EVENTS.filter(
      (ev) => categorizeAuditEvent(ev) !== 'payment_seal',
    );

    await act(async () => {
      root.render(
        <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
          <SignAuditTimelinePanel
            envelopeTitle="Hop dong dich vu"
            envelopeStatus="completed"
            certificateCode="LUDY-2026-009"
            sealedSha256={SAMPLE_SEALED_SHA}
            events={eventsWithoutPayment}
            onCopyText={onCopyText}
          />
        </IntlProvider>,
      );
    });

    expect(byTestId(container, 'sign-audit-filter-count-all')?.textContent).toBe('5');
    expect(byTestId(container, 'sign-audit-filter-count-signing_otp')?.textContent).toBe('2');
    expect(byTestId(container, 'sign-audit-filter-count-comments_revisions')?.textContent).toBe('2');
    expect(byTestId(container, 'sign-audit-filter-count-payment_seal')?.textContent).toBe('0');

    // Click Ký & OTP chip
    await act(async () => {
      dispatchClick(byTestId(container, 'sign-audit-filter-chip-signing_otp'));
    });

    expect(byTestId(container, 'sign-audit-filter-chip-signing_otp')?.getAttribute('aria-pressed')).toBe('true');
    expect(byTestId(container, 'sign-audit-filter-chip-all')?.getAttribute('aria-pressed')).toBe('false');
    expect(byTestId(container, 'sign-audit-event-row-2')).not.toBeNull();
    expect(byTestId(container, 'sign-audit-event-row-5')).not.toBeNull();
    expect(byTestId(container, 'sign-audit-event-row-3')).toBeNull();

    // Click 1-click Copy Summary while filtered to signing_otp
    await act(async () => {
      dispatchClick(byTestId(container, 'sign-audit-copy-summary-btn'));
    });

    expect(onCopyText).toHaveBeenCalledTimes(1);
    expect(copiedPayloads[0]).toContain('Bộ lọc: Ký & OTP (2 sự kiện)');
    expect(copiedPayloads[0]).toContain('a1b2c3d4e5f6');
    expect(copiedPayloads[0]).not.toContain('654321');
    expect(copiedPayloads[0]).not.toContain('sig_secret_999');
    expect(byTestId(container, 'sign-audit-copy-summary-btn')?.getAttribute('data-copied')).toBe('');
    expect(byTestId(container, 'sign-audit-copy-status')?.textContent).toBe('Đã sao chép tóm tắt lịch sử.');

    // Click empty category chip (payment_seal) and reset back to all
    await act(async () => {
      dispatchClick(byTestId(container, 'sign-audit-filter-chip-payment_seal'));
    });
    expect(byTestId(container, 'sign-audit-timeline-empty')).not.toBeNull();

    await act(async () => {
      dispatchClick(byTestId(container, 'sign-audit-reset-filter-btn'));
    });
    expect(byTestId(container, 'sign-audit-filter-chip-all')?.getAttribute('aria-pressed')).toBe('true');
    expect(byTestId(container, 'sign-audit-event-row-1')).not.toBeNull();
  });

  it('surfaces clipboard-failure feedback visibly and keeps copy button interactive for retry', async () => {
    harness = createScopedDomHarness();
    const body = harness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);

    const onCopyText = vi
      .fn<(text: string) => Promise<boolean>>()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);

    await act(async () => {
      root.render(
        <IntlProvider locale="en" messages={catalog('en')} timeZone="Asia/Ho_Chi_Minh">
          <SignAuditTimelinePanel
            envelopeTitle="Service Contract"
            envelopeStatus="completed"
            sealedSha256={SAMPLE_SEALED_SHA}
            events={SAMPLE_EVENTS}
            onCopyText={onCopyText}
          />
        </IntlProvider>,
      );
    });

    // First click fails
    await act(async () => {
      dispatchClick(byTestId(container, 'sign-audit-copy-summary-btn'));
    });
    expect(byTestId(container, 'sign-audit-copy-summary-btn')?.getAttribute('data-failed')).toBe('');
    expect(byTestId(container, 'sign-audit-copy-summary-btn')?.getAttribute('disabled')).toBeNull();
    expect(byTestId(container, 'sign-audit-copy-status')?.textContent).toContain('Could not copy to clipboard');

    // Retry succeeds
    await act(async () => {
      dispatchClick(byTestId(container, 'sign-audit-copy-summary-btn'));
    });
    expect(byTestId(container, 'sign-audit-copy-summary-btn')?.getAttribute('data-copied')).toBe('');
    expect(byTestId(container, 'sign-audit-copy-summary-btn')?.getAttribute('data-failed')).toBeNull();
    expect(byTestId(container, 'sign-audit-copy-status')?.textContent).toContain('Audit timeline summary copied.');
  });
});
