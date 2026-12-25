// SPDX-License-Identifier: AGPL-3.0-only
// Unit and mounted DOM tests for Wave 46B (Slice 150, #12698):
// Envelope Expiry Countdown Banner & 1-Click +7 / +14 Day Deadline Extension.
import { act, type ReactElement } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ExpiryCountdownBanner,
  SIGN_EXPIRY_COUNTDOWN_WINDOW_HOURS,
  computeExpiryCountdownState,
  type ExpiryCountdownBannerProps,
  type ExpiryCountdownExtendResult,
} from '../src/components/sign/expiry-countdown-banner.tsx';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const BASE_NOW = Date.parse('2026-12-25T04:00:00.000Z');
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

function isoAfter(ms: number): string {
  return new Date(BASE_NOW + ms).toISOString();
}

function renderWithIntl(locale: 'vi' | 'en', node: ReactElement): string {
  return renderToStaticMarkup(
    <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
      {node}
    </IntlProvider>,
  );
}

function walkNodes(root: FakeDomNode, predicate: (node: FakeDomNode) => boolean): FakeDomNode[] {
  const matches: FakeDomNode[] = [];
  const visit = (node: FakeDomNode) => {
    if (predicate(node)) matches.push(node);
    for (const child of node.childNodes) visit(child);
  };
  visit(root);
  return matches;
}

function findByTestId(root: FakeDomNode, testId: string): FakeDomNode | null {
  return walkNodes(root, (node) => node.getAttribute('data-testid') === testId)[0] ?? null;
}

function textOf(node: FakeDomNode | null): string {
  if (!node) return '';
  if (node.nodeType === 3) return node.nodeValue ?? '';
  return node.childNodes.map((child) => textOf(child)).join('');
}

function clickNode(node: FakeDomNode | null): void {
  node?.focus();
  node?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function makeDefaultProps(overrides: Partial<ExpiryCountdownBannerProps> = {}): ExpiryCountdownBannerProps {
  return {
    orgSlug: 'acme',
    envelopeId: '01900000-0000-7000-8000-000000000010',
    sessionScopeKey: 'user-1',
    status: 'sent',
    expiresAt: isoAfter(30 * HOUR_MS),
    canExtendExpiry: true,
    onExtendDays: vi.fn(async (days) => ({ expiresAt: isoAfter((30 + days * 24) * HOUR_MS) })),
    nowMs: BASE_NOW,
    ...overrides,
  };
}

describe('computeExpiryCountdownState (Wave 46B, Slice 150, #12698)', () => {
  it('returns null for non-pending statuses, missing/invalid dates, and deadlines beyond 72h', () => {
    expect(computeExpiryCountdownState({ status: 'draft', expiresAt: isoAfter(12 * HOUR_MS), nowMs: BASE_NOW })).toBeNull();
    expect(computeExpiryCountdownState({ status: 'completed', expiresAt: isoAfter(12 * HOUR_MS), nowMs: BASE_NOW })).toBeNull();
    expect(computeExpiryCountdownState({ status: 'voided', expiresAt: isoAfter(12 * HOUR_MS), nowMs: BASE_NOW })).toBeNull();
    expect(computeExpiryCountdownState({ status: 'declined', expiresAt: isoAfter(12 * HOUR_MS), nowMs: BASE_NOW })).toBeNull();
    expect(computeExpiryCountdownState({ status: 'sent', expiresAt: null, nowMs: BASE_NOW })).toBeNull();
    expect(computeExpiryCountdownState({ status: 'sent', expiresAt: 'not-a-date', nowMs: BASE_NOW })).toBeNull();
    expect(
      computeExpiryCountdownState({
        status: 'sent',
        expiresAt: isoAfter(SIGN_EXPIRY_COUNTDOWN_WINDOW_HOURS * HOUR_MS + 1),
        nowMs: BASE_NOW,
      }),
    ).toBeNull();
  });

  it('classifies warning (24h..72h), critical (<=24h), minutes (<1h), and expired accurately', () => {
    const at72h = computeExpiryCountdownState({
      status: 'sent',
      expiresAt: isoAfter(72 * HOUR_MS),
      nowMs: BASE_NOW,
    });
    expect(at72h).toMatchObject({ kind: 'days_hours', urgency: 'warning', days: 3, hours: 0, minutes: 0 });

    const at50h = computeExpiryCountdownState({
      status: 'in_progress',
      expiresAt: isoAfter(50 * HOUR_MS),
      nowMs: BASE_NOW,
    });
    expect(at50h).toMatchObject({ kind: 'days_hours', urgency: 'warning', days: 2, hours: 2, minutes: 0 });

    const at24h = computeExpiryCountdownState({
      status: 'sent',
      expiresAt: isoAfter(24 * HOUR_MS),
      nowMs: BASE_NOW,
    });
    expect(at24h).toMatchObject({ kind: 'days_hours', urgency: 'critical', days: 1, hours: 0, minutes: 0 });

    const at5h30m = computeExpiryCountdownState({
      status: 'sent',
      expiresAt: isoAfter(5 * HOUR_MS + 30 * MINUTE_MS),
      nowMs: BASE_NOW,
    });
    expect(at5h30m).toMatchObject({ kind: 'hours', urgency: 'critical', days: 0, hours: 5, minutes: 30 });

    const at59m30s = computeExpiryCountdownState({
      status: 'sent',
      expiresAt: isoAfter(59 * MINUTE_MS + 30_000),
      nowMs: BASE_NOW,
    });
    expect(at59m30s).toMatchObject({ kind: 'hours', urgency: 'critical', days: 0, hours: 1, minutes: 0 });

    const at30s = computeExpiryCountdownState({
      status: 'sent',
      expiresAt: isoAfter(30_000),
      nowMs: BASE_NOW,
    });
    expect(at30s).toMatchObject({ kind: 'minutes', urgency: 'critical', days: 0, hours: 0, minutes: 1 });

    const pastDeadline = computeExpiryCountdownState({
      status: 'sent',
      expiresAt: isoAfter(-1000),
      nowMs: BASE_NOW,
    });
    expect(pastDeadline).toMatchObject({ kind: 'expired', urgency: 'expired', remainingMs: 0 });

    const explicitExpired = computeExpiryCountdownState({
      status: 'expired',
      expiresAt: null,
      nowMs: BASE_NOW,
    });
    expect(explicitExpired).toMatchObject({ kind: 'expired', urgency: 'expired', expiresAt: null });
  });
});

describe('ExpiryCountdownBanner SSR & i18n parity', () => {
  it('renders localized VI and EN countdown banners with 44px touch targets (+7 / +14 days)', () => {
    const htmlVi = renderWithIntl(
      'vi',
      <ExpiryCountdownBanner {...makeDefaultProps({ expiresAt: isoAfter(6 * HOUR_MS + 15 * MINUTE_MS) })} />,
    );
    expect(htmlVi).toContain('data-testid="expiry-countdown-banner"');
    expect(htmlVi).toContain('Hết hạn trong 24 giờ');
    expect(htmlVi).toContain('Còn 6 giờ 15 phút');
    expect(htmlVi).toContain('+7 ngày');
    expect(htmlVi).toContain('+14 ngày');
    expect(htmlVi).toContain('min-h-11');

    const htmlEn = renderWithIntl(
      'en',
      <ExpiryCountdownBanner {...makeDefaultProps({ expiresAt: isoAfter(6 * HOUR_MS + 15 * MINUTE_MS) })} />,
    );
    expect(htmlEn).toContain('Expires within 24h');
    expect(htmlEn).toContain('6h 15m remaining');
    expect(htmlEn).toContain('+7 days');
    expect(htmlEn).toContain('+14 days');
  });

  it('hides extension buttons for read-only viewers and gates expired guidance and suppression cleanly', () => {
    const htmlReadOnly = renderWithIntl(
      'vi',
      <ExpiryCountdownBanner {...makeDefaultProps({ canExtendExpiry: false })} />,
    );
    expect(htmlReadOnly).toContain('data-testid="expiry-countdown-readonly-hint"');
    expect(htmlReadOnly).not.toContain('data-testid="expiry-countdown-extend-7-btn"');
    expect(htmlReadOnly).not.toContain('data-testid="expiry-countdown-extend-14-btn"');

    const htmlExpiredWithRecover = renderWithIntl(
      'vi',
      <ExpiryCountdownBanner
        {...makeDefaultProps({
          status: 'expired',
          expiresAt: isoAfter(-2 * HOUR_MS),
          canExtendExpiry: false,
          onRecoverExpired: () => undefined,
        })}
      />,
    );
    expect(htmlExpiredWithRecover).toContain('Đã hết hạn');
    expect(htmlExpiredWithRecover).toContain('data-testid="expiry-countdown-expired-guidance"');
    expect(htmlExpiredWithRecover).toContain('data-testid="expiry-countdown-recover-btn"');
    expect(htmlExpiredWithRecover).not.toContain('data-testid="expiry-countdown-extend-7-btn"');

    const htmlExpiredNoRecover = renderWithIntl(
      'vi',
      <ExpiryCountdownBanner
        {...makeDefaultProps({
          status: 'expired',
          expiresAt: isoAfter(-2 * HOUR_MS),
          canExtendExpiry: false,
        })}
      />,
    );
    expect(htmlExpiredNoRecover).toContain('Đã hết hạn');
    expect(htmlExpiredNoRecover).not.toContain('data-testid="expiry-countdown-expired-guidance"');
    expect(htmlExpiredNoRecover).not.toContain('data-testid="expiry-countdown-recover-btn"');

    const htmlSuppressed = renderWithIntl(
      'vi',
      <ExpiryCountdownBanner
        {...makeDefaultProps({
          status: 'expired',
          expiresAt: isoAfter(-2 * HOUR_MS),
          canExtendExpiry: false,
          suppressExpired: true,
        })}
      />,
    );
    expect(htmlSuppressed).toBe('');
  });

  it('renders nothing when envelope expires more than 72 hours from now', () => {
    const html = renderWithIntl(
      'vi',
      <ExpiryCountdownBanner {...makeDefaultProps({ expiresAt: isoAfter(96 * HOUR_MS) })} />,
    );
    expect(html).toBe('');
  });
});

describe('ExpiryCountdownBanner mounted DOM interactions', () => {
  const domHarness = createScopedDomHarness();

  afterEach(async () => {
    vi.useRealTimers();
    await domHarness.teardownScopedDom();
  });

  async function mountBanner(props: ExpiryCountdownBannerProps, locale: 'vi' | 'en' = 'vi') {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const render = async (nextProps: ExpiryCountdownBannerProps) => {
      await act(async () => {
        root.render(
          <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
            <ExpiryCountdownBanner {...nextProps} />
          </IntlProvider>,
        );
      });
    };

    await render(props);
    return { container, render };
  }

  it('ticks live clock across the 72-hour threshold when nowMs is omitted', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(BASE_NOW);

    const expiresJustOutsideWindow = isoAfter(SIGN_EXPIRY_COUNTDOWN_WINDOW_HOURS * HOUR_MS + 30_000);
    const { container } = await mountBanner(
      makeDefaultProps({
        expiresAt: expiresJustOutsideWindow,
        nowMs: undefined,
      }),
      'vi',
    );

    expect(findByTestId(container, 'expiry-countdown-banner')).toBeNull();

    await act(async () => {
      vi.advanceTimersByTime(60_000);
    });

    expect(findByTestId(container, 'expiry-countdown-banner')).not.toBeNull();
    expect(textOf(findByTestId(container, 'expiry-countdown-badge'))).toContain('Sắp hết hạn');
  });

  it('keeps banner and live region mounted when expiresAt updates past 72h before mutateAsync resolves, then clears stale confirmation on external change or close', async () => {
    let resolveExtend: ((value: ExpiryCountdownExtendResult) => void) | null = null;
    const onExtendDays = vi.fn(
      () =>
        new Promise<ExpiryCountdownExtendResult>((resolve) => {
          resolveExtend = resolve;
        }),
    );

    const initialProps = makeDefaultProps({ onExtendDays });
    const { container, render } = await mountBanner(initialProps, 'vi');

    const btn7 = findByTestId(container, 'expiry-countdown-extend-7-btn');
    const btn14 = findByTestId(container, 'expiry-countdown-extend-14-btn');
    expect(btn7).not.toBeNull();
    expect(btn14).not.toBeNull();

    // First click starts request; second click while pending is ignored.
    await act(async () => {
      clickNode(btn7);
      clickNode(btn14);
    });
    expect(onExtendDays).toHaveBeenCalledTimes(1);
    expect(onExtendDays).toHaveBeenCalledWith(7);

    // Simulate real React Query order: parent refetches expiresAt beyond 72h BEFORE mutateAsync resolves.
    const extendedIso = isoAfter((30 + 7 * 24) * HOUR_MS);
    await render({ ...initialProps, expiresAt: extendedIso });

    expect(findByTestId(container, 'expiry-countdown-banner')).not.toBeNull();
    expect(findByTestId(container, 'expiry-countdown-busy')).not.toBeNull();
    expect(findByTestId(container, 'expiry-countdown-live')).not.toBeNull();

    await act(async () => {
      resolveExtend?.({ expiresAt: extendedIso });
      await Promise.resolve();
    });

    const successNode = findByTestId(container, 'expiry-countdown-success');
    expect(successNode).not.toBeNull();
    expect(textOf(successNode)).toContain('+7 ngày');

    // If the envelope closes (completed/voided/declined), confirmation hides immediately.
    await render({ ...initialProps, status: 'completed', expiresAt: extendedIso });
    expect(findByTestId(container, 'expiry-countdown-banner')).toBeNull();

    // Re-opening on a new active deadline within 72h shows countdown without stale confirmation.
    await render({ ...initialProps, status: 'sent', expiresAt: isoAfter(10 * HOUR_MS) });
    expect(findByTestId(container, 'expiry-countdown-success')).toBeNull();
    expect(findByTestId(container, 'expiry-countdown-remaining')).not.toBeNull();
  });

  it('dismisses confirmation banner cleanly', async () => {
    const extendedIso = isoAfter((30 + 7 * 24) * HOUR_MS);
    const onExtendDays = vi.fn(async () => ({ expiresAt: extendedIso }));
    const initialProps = makeDefaultProps({ onExtendDays });
    const { container, render } = await mountBanner(initialProps, 'vi');

    await act(async () => {
      clickNode(findByTestId(container, 'expiry-countdown-extend-7-btn'));
      await Promise.resolve();
    });

    await render({ ...initialProps, expiresAt: extendedIso });
    expect(findByTestId(container, 'expiry-countdown-success')).not.toBeNull();

    await act(async () => {
      clickNode(findByTestId(container, 'expiry-countdown-dismiss-btn'));
    });
    expect(findByTestId(container, 'expiry-countdown-banner')).toBeNull();
  });

  it('maps SIGN_VERSION_CONFLICT errors and clears error on custom-date open or external deadline change', async () => {
    const onExtendDays = vi.fn(async () => {
      const err = new Error('conflict') as Error & { code?: string };
      err.code = 'SIGN_VERSION_CONFLICT';
      throw err;
    });
    const onOpenCustomExtend = vi.fn();

    const initialProps = makeDefaultProps({ onExtendDays, onOpenCustomExtend });
    const { container, render } = await mountBanner(initialProps, 'en');
    const btn14 = findByTestId(container, 'expiry-countdown-extend-14-btn');

    await act(async () => {
      clickNode(btn14);
      await Promise.resolve();
    });

    expect(onExtendDays).toHaveBeenCalledWith(14);
    const errorNode = findByTestId(container, 'expiry-countdown-error');
    expect(errorNode).not.toBeNull();
    expect(textOf(errorNode)).toContain('updated elsewhere');

    // Clicking Custom date clears stale error and opens dialog.
    await act(async () => {
      clickNode(findByTestId(container, 'expiry-countdown-custom-btn'));
    });
    expect(onOpenCustomExtend).toHaveBeenCalledTimes(1);
    expect(findByTestId(container, 'expiry-countdown-error')).toBeNull();

    // Trigger error again and verify external expiresAt change clears it too.
    await act(async () => {
      clickNode(findByTestId(container, 'expiry-countdown-extend-14-btn'));
      await Promise.resolve();
    });
    expect(findByTestId(container, 'expiry-countdown-error')).not.toBeNull();

    await render({ ...initialProps, expiresAt: isoAfter(18 * HOUR_MS) });
    expect(findByTestId(container, 'expiry-countdown-error')).toBeNull();
  });

  it('pins async completion to org/envelope/session scope so late responses after switching scope are discarded', async () => {
    let rejectExtend: ((err: Error) => void) | null = null;
    const onExtendDays = vi.fn(
      () =>
        new Promise<ExpiryCountdownExtendResult>((_resolve, reject) => {
          rejectExtend = reject;
        }),
    );

    const propsA = makeDefaultProps({ orgSlug: 'org-a', envelopeId: 'env-a', sessionScopeKey: 'user-a', onExtendDays });
    const { container, render } = await mountBanner(propsA, 'vi');

    await act(async () => {
      clickNode(findByTestId(container, 'expiry-countdown-extend-7-btn'));
    });
    expect(onExtendDays).toHaveBeenCalledTimes(1);

    // Switch org/envelope before the in-flight request settles.
    await render({ ...propsA, orgSlug: 'org-b', envelopeId: 'env-b', sessionScopeKey: 'user-b' });

    await act(async () => {
      rejectExtend?.(new Error('stale org failure'));
      await Promise.resolve();
    });

    expect(findByTestId(container, 'expiry-countdown-error')).toBeNull();
    expect(findByTestId(container, 'expiry-countdown-success')).toBeNull();
  });
});
