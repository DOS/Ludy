// SPDX-License-Identifier: AGPL-3.0-only
// Meeting bot card UI tests (ADR-0052 L4b-5, #6083): hidden unless recorder + enabled + session, EN/VI say/paste notice,
// accurate Zoom host/participant disclosure controls (noting no host remove action), confirm notice button, 44px touch target on Stop & delete, and i18n parity.
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { BotStatus } from '@ludy/kernel-contract';
import { RECORDING_NOTICE } from '@ludy/meeting-recorder';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { KERNEL_ERROR_CODES } from '../src/lib/kernel-errors.ts';

const client = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('../src/i18n/provider.tsx', () => ({
  useFormat: () => ({ dateTime: (v: string) => `dt:${v.slice(0, 16)}` }),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  client.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), queryClient: client.current, errorMessage: String };
});

const { MeetingBotCard, botActive } = await import('../src/components/meeting-bot.tsx');

const baseSession = (over: Partial<NonNullable<BotStatus['session']>> = {}): NonNullable<BotStatus['session']> => ({
  sessionId: '01900000-0000-7000-8000-000000000010',
  status: 'claimed',
  createdAt: '2026-12-04T10:00:00.000Z',
  expiresAt: '2026-12-04T10:10:00.000Z',
  claimedAt: '2026-12-04T10:01:00.000Z',
  noticeConfirmedAt: null,
  endedAt: null,
  captureOpen: true,
  captureLost: false,
  chunkCount: 0,
  ...over,
});

function renderCard(
  status: BotStatus,
  props: { isRecorder?: boolean; meetingLanguage?: string } = {},
  locale: 'en' | 'vi' = 'vi',
) {
  client.current.setQueryData(['meetings', 'bot', 'status'], status);
  return renderToStaticMarkup(
    <QueryClientProvider client={client.current}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        <MeetingBotCard
          meetingId="01900000-0000-7000-8000-000000000001"
          isRecorder={props.isRecorder ?? true}
          meetingLanguage={props.meetingLanguage ?? 'vi'}
        />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('MeetingBotCard (#6083)', () => {
  it('renders nothing when not the recorder, when bot is disabled, or when there is no session', () => {
    expect(renderCard({ enabled: true, session: baseSession() }, { isRecorder: false })).toBe('');
    expect(renderCard({ enabled: false, session: baseSession() })).toBe('');
    expect(renderCard({ enabled: true, session: null })).toBe('');
  });

  it('shows the EN/VI say/paste notice, confirm notice action, accurate Zoom host controls, and 44px Stop & delete button', () => {
    const htmlVi = renderCard({ enabled: true, session: baseSession() }, { meetingLanguage: 'vi' }, 'vi');
    expect(htmlVi).toContain('data-testid="meeting-bot-card"');
    expect(htmlVi).toContain(RECORDING_NOTICE.text.vi);
    expect(htmlVi).toContain('data-testid="meeting-bot-notice-pending"');
    expect(htmlVi).toContain('data-testid="meeting-bot-confirm-notice"');
    expect(htmlVi).toContain('data-testid="meeting-bot-zoom-controls"');
    expect(htmlVi).toContain('Zoom không có nút để chủ phòng hay quản trị viên gỡ hoặc xóa ứng dụng');
    expect(htmlVi).toContain('data-testid="meeting-bot-stop"');
    expect(htmlVi).toContain('max-sm:min-h-11');

    const htmlEn = renderCard({ enabled: true, session: baseSession() }, { meetingLanguage: 'en' }, 'en');
    expect(htmlEn).toContain(RECORDING_NOTICE.text.en);
    expect(htmlEn).toContain('Zoom has no host or admin button to remove an app from a meeting');
    expect(htmlEn).toContain('Stop and delete pieces');
  });

  it('shows the confirmed timestamp and hides the confirm button once noticeConfirmedAt is set', () => {
    const html = renderCard(
      { enabled: true, session: baseSession({ noticeConfirmedAt: '2026-12-04T10:02:00.000Z', chunkCount: 3 }) },
      {},
      'en',
    );
    expect(html).toContain('data-testid="meeting-bot-notice-confirmed"');
    expect(html).toContain('dt:2026-12-04T10:02');
    expect(html).toContain('Stored live pieces: 3');
    expect(html).not.toContain('data-testid="meeting-bot-confirm-notice"');
  });

  it('renders the dropped-stream notice when ended with captureLost', () => {
    const html = renderCard(
      {
        enabled: true,
        session: baseSession({
          status: 'ended',
          endedAt: '2026-12-04T10:05:00.000Z',
          captureOpen: false,
          captureLost: true,
          chunkCount: 2,
        }),
      },
      {},
      'en',
    );
    expect(html).toContain('data-testid="meeting-bot-lost"');
    expect(html).toContain('Stream dropped');
    // Unfinalized chunks remain, so Stop and delete stays available to discard them.
    expect(html).toContain('data-testid="meeting-bot-stop"');
  });

  it('hides Stop and delete once ended with zero chunks and closed capture', () => {
    const html = renderCard(
      {
        enabled: true,
        session: baseSession({
          status: 'ended',
          endedAt: '2026-12-04T10:05:00.000Z',
          captureOpen: false,
          captureLost: false,
          chunkCount: 0,
        }),
      },
      {},
      'en',
    );
    expect(html).not.toContain('data-testid="meeting-bot-stop"');
    expect(html).not.toContain('data-testid="meeting-bot-confirm-notice"');
  });
});

describe('botActive & i18n parity (#6083)', () => {
  it('polls while waiting or claimed with active capture', () => {
    expect(botActive({ enabled: true, session: baseSession({ status: 'waiting', captureOpen: true }) })).toBe(true);
    expect(botActive({ enabled: true, session: baseSession({ status: 'waiting', captureOpen: false }) })).toBe(true);
    expect(botActive({ enabled: true, session: baseSession({ status: 'claimed', captureOpen: true }) })).toBe(true);
    expect(botActive({ enabled: true, session: baseSession({ status: 'ended', captureOpen: false }) })).toBe(false);
    expect(botActive({ enabled: true, session: baseSession({ status: 'claimed', captureOpen: false, noticeConfirmedAt: '2026-12-04T10:02:00.000Z' }) })).toBe(false);
    // Waiting for the recorder's click on the notice: still read, though the capture's heartbeat has lapsed (a refused piece renews none, #7106).
    // (claimedAt of baseSession is 10:01; the wait is read for fifteen minutes from the claim, and not for ever when the bot died before the click.)
    const claimed = Date.parse('2026-12-04T10:01:00.000Z');
    const waiting = { enabled: true, session: baseSession({ status: 'claimed', captureOpen: false, noticeConfirmedAt: null }) };
    expect(botActive(waiting, claimed + 5 * 60_000)).toBe(true);
    expect(botActive(waiting, claimed + 16 * 60_000)).toBe(false);
    expect(botActive({ enabled: true, session: baseSession({ status: 'claimed', captureOpen: false, noticeConfirmedAt: null, claimedAt: null }) }, claimed)).toBe(false);
    expect(botActive({ enabled: false, session: baseSession() })).toBe(false);
    expect(botActive({ enabled: true, session: null })).toBe(false);
  });

  it('matches en and vi keys for meetings.bot, commands.meetings.bot, and BOT_SESSION_NOT_FOUND', () => {
    const flatKeys = (obj: Record<string, unknown>, prefix = ''): string[] =>
      Object.entries(obj).flatMap(([k, v]) =>
        typeof v === 'object' && v !== null ? flatKeys(v as Record<string, unknown>, prefix ? `${prefix}.${k}` : k) : [prefix ? `${prefix}.${k}` : k],
      );
    expect(flatKeys(en.meetings.bot as unknown as Record<string, unknown>).sort()).toEqual(
      flatKeys(viMessages.meetings.bot as unknown as Record<string, unknown>).sort(),
    );
    expect(Object.keys(en.commands.meetings.bot).sort()).toEqual(Object.keys(viMessages.commands.meetings.bot).sort());
    expect(KERNEL_ERROR_CODES).toContain('BOT_SESSION_NOT_FOUND');
  });
});
