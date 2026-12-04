// SPDX-License-Identifier: AGPL-3.0-only
// "Hẹn thanh toán" (#6098 steps 1 and 2), rendered on the server:
// - Step 1: shows cited published line, customer selector for 2+ overdue customers, already-paused status when
//   pausedUntil covers promisedOn, and nothing when Finance/Meetings is uninstalled or config fails.
// - Step 2: shows the Vy trigger card (AiActionButton) when deterministic proposal is null, overdue parties exist,
//   and meetings.pay_promise status is enabled; stays hidden when status is disabled (AI off). Asserts VI/EN parity.
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';

const client = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));
const modules = vi.hoisted(() => ({ current: ['kernel', 'finance', 'meetings'] as string[], fail: false }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  client.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')) });
        if (prop === 'mutationOptions') return (opts: unknown) => opts ?? {};
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), queryClient: client.current, errorMessage: String };
});

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => {
    if (modules.fail) throw new Error('config not loaded');
    return { modules: modules.current };
  },
}));

const { MeetingPayPromise, payPromiseRunCodeOf, payPromiseNoneKey, buildPayPromisePauseInput, resolvePayPromiseNotice } = await import(
  '../src/components/meeting-pay-promise.tsx'
);

const P1 = '0197a3c0-1111-7000-8000-000000000011';
const P2 = '0197a3c0-1111-7000-8000-000000000012';
const M1 = '0197a3c0-1111-7000-8000-000000000001';

const PROPOSAL = {
  promisedOn: '2026-12-20',
  citedLine: 'Khách hẹn thanh toán vào ngày 20/12/2026',
  sourceKind: 'decision' as const,
  sourceIndex: 0,
  itemId: null,
};

function render(
  data: unknown,
  locale: 'en' | 'vi' = 'en',
  vyStatus?: { meetingId: string; enabled: boolean; reason: 'off' | 'not_recorder' | null },
): string {
  if (data !== undefined) client.current.setQueryData(['meetings', 'payPromise', 'check'], data);
  if (vyStatus !== undefined) client.current.setQueryData(['meetings', 'payPromise', 'status'], vyStatus);
  return renderToStaticMarkup(
    <QueryClientProvider client={client.current}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        <MeetingPayPromise meetingId={M1} />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('MeetingPayPromise', () => {
  beforeEach(() => {
    client.current.clear();
    modules.current = ['kernel', 'finance', 'meetings'];
    modules.fail = false;
  });

  it('renders cited line, party name, and apply button for a single overdue customer', () => {
    const html = render({
      meetingId: M1,
      parties: [{ partyId: P1, name: 'Công ty Hoa Mai', pausedUntil: null }],
      proposal: PROPOSAL,
    });
    expect(html).toContain('data-testid="meeting-pay-promise"');
    expect(html).toContain('data-testid="meeting-pay-promise-cited"');
    expect(html).toContain('Khách hẹn thanh toán vào ngày 20/12/2026');
    expect(html).toContain('Công ty Hoa Mai');
    expect(html).toContain('20/12/2026');
    expect(html).toContain('data-testid="meeting-pay-promise-apply"');
    expect(html).not.toContain('data-testid="meeting-pay-promise-party"');
    expect(html).not.toContain('data-testid="meeting-pay-promise-already-paused"');
  });

  it('renders a customer selector when multiple overdue customers are linked', () => {
    const html = render({
      meetingId: M1,
      parties: [
        { partyId: P1, name: 'Công ty Hoa Mai', pausedUntil: null },
        { partyId: P2, name: 'Công ty Nam Phương', pausedUntil: null },
      ],
      proposal: PROPOSAL,
    });
    expect(html).toContain('data-testid="meeting-pay-promise-party"');
    expect(html).toContain('Công ty Hoa Mai');
    expect(html).toContain('Công ty Nam Phương');
    expect(html).toContain('disabled=""');
  });

  it('shows already-paused status and disables apply when pausedUntil covers promisedOn', () => {
    const html = render({
      meetingId: M1,
      parties: [{ partyId: P1, name: 'Công ty Hoa Mai', pausedUntil: '2026-12-25' }],
      proposal: PROPOSAL,
    });
    expect(html).toContain('data-testid="meeting-pay-promise-already-paused"');
    expect(html).toContain('25/12/2026');
    expect(html).toContain('disabled=""');
  });

  it('shows the Vy trigger card when proposal is null, overdue parties exist, and AI status is enabled', () => {
    const html = render(
      { meetingId: M1, parties: [{ partyId: P1, name: 'Công ty Hoa Mai', pausedUntil: null }], proposal: null },
      'vi',
      { meetingId: M1, enabled: true, reason: null },
    );
    expect(html).toContain('data-testid="meeting-pay-promise-vy-card"');
    expect(html).toContain('data-testid="meeting-pay-promise-vy"');
    expect(html).toContain(viMessages.meetings.payPromise.askVy);

    expect(payPromiseRunCodeOf('PAY_PROMISE_TIMEOUT')).toBe('PAY_PROMISE_TIMEOUT');
    expect(payPromiseRunCodeOf('UNKNOWN_CODE')).toBe('default');
    expect(payPromiseRunCodeOf(null)).toBe('default');
    expect(payPromiseNoneKey(0)).toBe('vyNone');
    expect(payPromiseNoneKey(1)).toBe('vyUnchecked');
  });

  it('renders nothing without Finance, without Meetings, with AI off when proposal is null, or when config fails', () => {
    expect(
      render(
        { meetingId: M1, parties: [{ partyId: P1, name: 'Hoa Mai', pausedUntil: null }], proposal: null },
        'en',
        { meetingId: M1, enabled: false, reason: 'off' },
      ),
    ).toBe('');
    expect(render({ meetingId: M1, parties: [{ partyId: P1, name: 'Hoa Mai', pausedUntil: null }], proposal: null })).toBe('');
    expect(render({ meetingId: M1, parties: [], proposal: PROPOSAL })).toBe('');

    modules.current = ['kernel', 'meetings'];
    expect(render({ meetingId: M1, parties: [{ partyId: P1, name: 'Hoa Mai', pausedUntil: null }], proposal: PROPOSAL })).toBe('');

    modules.current = ['kernel', 'finance'];
    expect(render({ meetingId: M1, parties: [{ partyId: P1, name: 'Hoa Mai', pausedUntil: null }], proposal: PROPOSAL })).toBe('');

    modules.current = ['kernel', 'finance', 'meetings'];
    modules.fail = true;
    expect(render({ meetingId: M1, parties: [{ partyId: P1, name: 'Hoa Mai', pausedUntil: null }], proposal: PROPOSAL })).toBe('');
  });

  it('has matching VI and EN keys without em dashes', () => {
    const html = render(
      { meetingId: M1, parties: [{ partyId: P1, name: 'Công ty Hoa Mai', pausedUntil: null }], proposal: PROPOSAL },
      'vi',
    );
    expect(html).toContain(viMessages.meetings.payPromise.title);
    const flatKeys = (o: Record<string, unknown>): string[] =>
      Object.entries(o).flatMap(([k, v]) => (typeof v === 'string' ? [k] : flatKeys(v as Record<string, unknown>).map((s) => `${k}.${s}`)));
    const flatValues = (o: Record<string, unknown>): string[] =>
      Object.values(o).flatMap((v) => (typeof v === 'string' ? [v] : flatValues(v as Record<string, unknown>)));

    expect(flatKeys(viMessages.meetings.payPromise as unknown as Record<string, unknown>).sort()).toEqual(
      flatKeys(en.meetings.payPromise as unknown as Record<string, unknown>).sort(),
    );
    expect(flatKeys(viMessages.commands.meetings.pay_promise as unknown as Record<string, unknown>).sort()).toEqual(
      flatKeys(en.commands.meetings.pay_promise as unknown as Record<string, unknown>).sort(),
    );
    for (const val of flatValues(viMessages.meetings.payPromise as unknown as Record<string, unknown>)) {
      expect(val.includes(String.fromCharCode(0x2014))).toBe(false);
    }
    for (const val of flatValues(en.meetings.payPromise as unknown as Record<string, unknown>)) {
      expect(val.includes(String.fromCharCode(0x2014))).toBe(false);
    }
  });

  it('sends keepLongerPausedUntil and distinguishes a longer concurrent pause in notice state', () => {
    expect(buildPayPromisePauseInput(P1, '2026-12-20')).toEqual({
      partyId: P1,
      pausedUntil: '2026-12-20',
      keepLongerPausedUntil: true,
    });
    expect(resolvePayPromiseNotice('Công ty Hoa Mai', '2026-12-20', '2026-12-20')).toEqual({
      partyName: 'Công ty Hoa Mai',
      date: '20/12/2026',
      alreadyLonger: false,
    });
    expect(resolvePayPromiseNotice('Công ty Hoa Mai', '2026-12-20', '2026-12-28')).toEqual({
      partyName: 'Công ty Hoa Mai',
      date: '28/12/2026',
      alreadyLonger: true,
    });
  });
});
