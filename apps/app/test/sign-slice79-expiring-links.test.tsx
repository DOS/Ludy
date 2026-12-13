// SPDX-License-Identifier: AGPL-3.0-only
// Unit and SSR tests for eSign Slice 79 (#8501): signing links about to expire, on the Action needed tab.
// - The 72 hour and 7 day windows, active contracts and signers still to sign only, one row per contract, deduplicated
// - Soonest first, ties by contract id, and the cut-off page note
// - Time left and the Vietnam time deadline, and the new deadline the extension gives (as the server computes it)
// - Server refusals mapped per contract, one command per contract with a result each (a refusal never stops the rest)
// - Explicit selection helpers (batch only over what the person picked and is still listed)
// - Copy-only VI/EN nudges (no em or en dashes, no link), Vy text with link sentences dropped plus the deadline
// - SignExpiringLinksView SSR (rows, time left, writers only get extend, remind and selection, run summary, alerts)
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi as vitest } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';
import {
  EXPIRING_LINKS_EXTEND_DAYS,
  EXPIRING_LINKS_WINDOWS,
  buildExpiringLinksQueue,
  buildExpiringNudge,
  composeVyExpiringNudge,
  expiringDeadlineNote,
  expiringLinkErrorKey,
  expiringLinksTruncated,
  expiringTimeLeft,
  extendedExpiryIso,
  formatExpiringTimeLeft,
  formatVnDeadline,
  isConfidentialExpiringSource,
  isWithinExpiringWindow,
  runPerEnvelope,
  selectedExpiringIds,
  stripExpiringLinkSentences,
  toggleAllExpiringSelection,
  toggleExpiringSelection,
  type ExpiringEnvelopeRow,
  type ExpiringSigner,
  type ExpiringSignerSource,
} from '../src/lib/sign-expiring-links.ts';

vitest.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement: h } = await import('react');
  return {
    ...(await importOriginal<object>()),
    Link: ({ children, to }: { children?: ReactNode; to: string }) => h('a', { href: to }, children),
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
    // Only the AI meter read is wired; no `sign.ai.draft_invite`, so the panel shows no Vy control.
    orpc: {
      ai: {
        meter: {
          queryOptions: () => ({ queryKey: ['ai', 'meter', 'sign'], queryFn: () => Promise.resolve(undefined) }),
        },
      },
    },
  };
});

const mockSignApi = vitest.hoisted(() => ({
  getSignerProgress: vitest.fn(() => new Promise(() => undefined)),
  getEnvelope: vitest.fn(),
  extendEnvelopeExpiry: vitest.fn(),
  remindEnvelope: vitest.fn(),
}));

vitest.mock('../src/lib/sign-api.ts', () => ({
  signApi: mockSignApi,
}));

vitest.mock('../src/lib/toast.ts', () => ({ toast: vitest.fn() }));

vitest.mock('@ludy/ui/components/dialog', async () => {
  const { createElement: h } = await import('react');
  type Props = Record<string, unknown> & { children?: ReactNode };
  const pass =
    (tag: string) =>
    ({ children, ...rest }: Props) =>
      h(tag, rest, children);
  return {
    Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) => (open ? h('div', null, children) : null),
    DialogContent: ({ children, closeLabel: _closeLabel, ...rest }: Props) => h('div', { role: 'dialog', ...rest }, children),
    DialogHeader: pass('div'),
    DialogTitle: pass('h2'),
    DialogDescription: pass('p'),
    DialogFooter: pass('div'),
  };
});

// The real button reads the AI meter through a query; these tests only check where the Vy part shows.
vitest.mock('../src/components/ai-action-button.tsx', async () => {
  const { createElement: h } = await import('react');
  return {
    AiActionButton: ({ children, 'data-testid': testId }: { children?: ReactNode; 'data-testid'?: string }) =>
      h('button', { type: 'button', 'data-testid': testId }, children),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

import {
  SignExpiringLinksPanel,
  SignExpiringLinksView,
} from '../src/components/sign/sign-expiring-links-panel.tsx';

const NOW_MS = Date.parse('2026-12-10T05:00:00Z');
const HOUR = 3_600_000;
const DASHES = /[\u2013\u2014]/;

function uid(n: number): string {
  return `01950000-0000-7000-8000-${String(n).padStart(12, '0')}`;
}

function inHours(hours: number): string {
  return new Date(NOW_MS + hours * HOUR).toISOString();
}

function makeItem(signerN: number, envelopeN: number, overrides: Partial<ExpiringSignerSource> = {}): ExpiringSignerSource {
  return {
    signerId: uid(signerN),
    envelopeId: uid(envelopeN),
    envelopeTitle: `Hợp đồng ${String(envelopeN)}`,
    envelopeStatus: 'sent',
    signerName: `Chị Lan ${String(signerN)}`,
    signerStatus: 'pending',
    signerRole: 'signer',
    deliveryMode: 'email',
    hasEmail: true,
    expiresAt: inHours(5),
    lastRemindedAt: null,
    createdBy: uid(500),
    ...overrides,
  };
}

function makeSigner(overrides: Partial<ExpiringSigner> = {}): ExpiringSigner {
  return {
    signerId: uid(800),
    name: 'Chị Lan',
    status: 'pending',
    role: 'signer',
    deliveryMode: 'link',
    hasEmail: false,
    lastRemindedAt: null,
    ...overrides,
  };
}

function makeRow(overrides: Partial<ExpiringEnvelopeRow> = {}): ExpiringEnvelopeRow {
  return {
    envelopeId: uid(900),
    title: 'Hợp đồng thiết kế logo',
    expiresAt: '2026-12-11T05:00:00Z',
    msLeft: 24 * HOUR,
    createdBy: uid(500),
    signers: [makeSigner()],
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

describe('expiring links queue: window, filters and order', () => {
  it('keeps the default and wide windows and the one-tap extensions', () => {
    expect(EXPIRING_LINKS_WINDOWS).toEqual([72, 168]);
    expect(EXPIRING_LINKS_EXTEND_DAYS).toEqual([3, 7]);
  });

  it('counts an expiry inside the window only when it is still ahead', () => {
    expect(isWithinExpiringWindow(inHours(1), NOW_MS, 72)).toBe(true);
    expect(isWithinExpiringWindow(inHours(72), NOW_MS, 72)).toBe(true);
    expect(isWithinExpiringWindow(new Date(NOW_MS + 72 * HOUR + 1).toISOString(), NOW_MS, 72)).toBe(false);
    expect(isWithinExpiringWindow(inHours(100), NOW_MS, 72)).toBe(false);
    expect(isWithinExpiringWindow(inHours(100), NOW_MS, 168)).toBe(true);
    expect(isWithinExpiringWindow(new Date(NOW_MS).toISOString(), NOW_MS, 72)).toBe(false);
    expect(isWithinExpiringWindow(inHours(-1), NOW_MS, 72)).toBe(false);
    expect(isWithinExpiringWindow('not a date', NOW_MS, 72)).toBe(false);
    expect(isWithinExpiringWindow(null, NOW_MS, 72)).toBe(false);
  });

  it('lists active contracts with signers still to sign, one row per contract, deduplicated', () => {
    const items: ExpiringSignerSource[] = [
      makeItem(1, 10, { expiresAt: inHours(30) }),
      makeItem(2, 10, { expiresAt: inHours(30), signerStatus: 'viewed' }),
      // The same signer twice: listed once.
      makeItem(2, 10, { expiresAt: inHours(30), signerStatus: 'viewed' }),
      makeItem(3, 10, { expiresAt: inHours(30), signerStatus: 'signed' }),
      makeItem(4, 10, { expiresAt: inHours(30), signerRole: 'cc' }),
      makeItem(5, 11, { expiresAt: inHours(10), signerStatus: 'waiting', signerRole: 'approver' }),
      makeItem(6, 12, { expiresAt: inHours(10), signerStatus: 'declined' }),
      makeItem(7, 13, { expiresAt: inHours(10), envelopeStatus: 'completed' }),
      makeItem(8, 14, { expiresAt: inHours(-2) }),
      makeItem(9, 15, { expiresAt: inHours(100) }),
      makeItem(10, 16, { expiresAt: null }),
      makeItem(11, 17, { expiresAt: inHours(20), envelopeStatus: 'in_progress', envelopeTitle: '  ' }),
    ];
    const queue = buildExpiringLinksQueue({ items, nowMs: NOW_MS, windowHours: 72 });
    expect(queue.windowHours).toBe(72);
    expect(queue.rows.map((row) => row.envelopeId)).toEqual([uid(11), uid(17), uid(10)]);
    const first = queue.rows[0];
    expect(first?.msLeft).toBe(10 * HOUR);
    expect(first?.signers.map((signer) => signer.role)).toEqual(['approver']);
    expect(queue.rows[1]?.title).toBe('');
    const multi = queue.rows[2];
    expect(multi?.signers.map((signer) => signer.signerId)).toEqual([uid(1), uid(2)]);
    expect(multi?.signers.map((signer) => signer.status)).toEqual(['pending', 'viewed']);
    expect(multi?.createdBy).toBe(uid(500));
  });

  it('widens to 7 days and orders soonest first with ties by contract id', () => {
    const items = [
      makeItem(1, 30, { expiresAt: inHours(100) }),
      makeItem(2, 32, { expiresAt: inHours(12) }),
      makeItem(3, 31, { expiresAt: inHours(12) }),
    ];
    expect(buildExpiringLinksQueue({ items, nowMs: NOW_MS, windowHours: 72 }).rows).toHaveLength(2);
    const wide = buildExpiringLinksQueue({ items, nowMs: NOW_MS, windowHours: 168 });
    expect(wide.windowHours).toBe(168);
    expect(wide.rows.map((row) => row.envelopeId)).toEqual([uid(31), uid(32), uid(30)]);
    expect(buildExpiringLinksQueue({ items: null, nowMs: NOW_MS, windowHours: 72 }).rows).toEqual([]);
  });

  it('flags a signer page or 500-envelope active scan that was cut off', () => {
    expect(expiringLinksTruncated({ items: [1, 2], counts: { expiring_soon: 3 } })).toBe(true);
    expect(expiringLinksTruncated({ items: [1, 2], counts: { expiring_soon: 2 } })).toBe(false);
    expect(expiringLinksTruncated({ items: [1, 2], counts: { expiring_soon: 2 }, scanTruncated: true })).toBe(true);
    expect(expiringLinksTruncated({ items: [], counts: { expiring_soon: 0 }, scanTruncated: true })).toBe(true);
    expect(expiringLinksTruncated({ items: [1, 2], counts: { expiring_soon: 2 }, scanTruncated: false })).toBe(false);
    expect(expiringLinksTruncated({ items: [] })).toBe(false);
    expect(expiringLinksTruncated(undefined)).toBe(false);
  });
});

describe('expiring links: time left, deadline and extension preview', () => {
  it('rounds the time left down to hours under 48 hours, else days', () => {
    expect(expiringTimeLeft(30 * 60_000)).toEqual({ unit: 'lessThanHour' });
    expect(expiringTimeLeft(5 * HOUR + 59 * 60_000)).toEqual({ unit: 'hours', value: 5 });
    expect(expiringTimeLeft(47.9 * HOUR)).toEqual({ unit: 'hours', value: 47 });
    expect(expiringTimeLeft(48 * HOUR)).toEqual({ unit: 'days', value: 2 });
    expect(expiringTimeLeft(100 * HOUR)).toEqual({ unit: 'days', value: 4 });
    expect(formatExpiringTimeLeft(30 * 60_000, 'vi')).toBe('chưa đến 1 giờ');
    expect(formatExpiringTimeLeft(30 * 60_000, 'en')).toBe('less than an hour');
    expect(formatExpiringTimeLeft(5 * HOUR, 'vi')).toBe('khoảng 5 giờ');
    expect(formatExpiringTimeLeft(HOUR, 'en')).toBe('about 1 hour');
    expect(formatExpiringTimeLeft(5 * HOUR, 'en')).toBe('about 5 hours');
    expect(formatExpiringTimeLeft(50 * HOUR, 'vi')).toBe('khoảng 2 ngày');
    expect(formatExpiringTimeLeft(50 * HOUR, 'en')).toBe('about 2 days');
  });

  it('shows the deadline in Vietnam time and keeps unparsable text', () => {
    expect(formatVnDeadline('2026-12-10T05:00:00Z')).toBe('12:00 10/12/2026');
    expect(formatVnDeadline('2026-12-10T17:30:00Z')).toBe('00:30 11/12/2026');
    expect(formatVnDeadline('not a date')).toBe('not a date');
  });

  it('previews the new deadline from the later of the deadline and now', () => {
    expect(extendedExpiryIso(inHours(10), 3, NOW_MS)).toBe(new Date(NOW_MS + 82 * HOUR).toISOString());
    expect(extendedExpiryIso(inHours(-5), 7, NOW_MS)).toBe(new Date(NOW_MS + 168 * HOUR).toISOString());
    expect(extendedExpiryIso('not a date', 3, NOW_MS)).toBe(new Date(NOW_MS + 72 * HOUR).toISOString());
  });

  it('keeps HR contracts and meeting minutes out of the Zalo text and Vy', () => {
    expect(isConfidentialExpiringSource('hr_contract')).toBe(true);
    expect(isConfidentialExpiringSource('meeting_minutes')).toBe(true);
    expect(isConfidentialExpiringSource('upload')).toBe(false);
    expect(isConfidentialExpiringSource(null)).toBe(false);
    expect(isConfidentialExpiringSource(undefined)).toBe(false);
  });
});

describe('expiring links: per contract commands, errors and selection', () => {
  it('maps the server refusals of extend and remind to messages', () => {
    expect(expiringLinkErrorKey({ code: 'SIGN_VERSION_CONFLICT' })).toBe('versionConflict');
    expect(expiringLinkErrorKey({ code: 'SIGN_ENVELOPE_NOT_ACTIVE' })).toBe('notActive');
    expect(expiringLinkErrorKey({ code: 'SIGN_ENVELOPE_EXPIRED' })).toBe('expired');
    expect(expiringLinkErrorKey({ code: 'SIGN_INVALID_EXPIRY' })).toBe('invalidExpiry');
    expect(expiringLinkErrorKey({ code: 'SIGN_FORBIDDEN' })).toBe('forbidden');
    expect(expiringLinkErrorKey({ code: 'FORBIDDEN' })).toBe('forbidden');
    expect(expiringLinkErrorKey({ code: 'SIGN_REMIND_RATE_LIMITED' })).toBe('rateLimited');
    expect(expiringLinkErrorKey({ code: 'SIGN_NO_PENDING_SIGNERS' })).toBe('noPendingSigners');
    expect(expiringLinkErrorKey({ code: 'SIGN_ENVELOPE_NOT_FOUND' })).toBe('notFound');
    expect(expiringLinkErrorKey({ code: 'SOMETHING_ELSE' })).toBeNull();
    expect(expiringLinkErrorKey(new Error('boom'))).toBeNull();
    expect(expiringLinkErrorKey('boom')).toBeNull();
    expect(expiringLinkErrorKey(null)).toBeNull();
  });

  it('runs one command per contract in turn, keeps going after a refusal and runs a duplicate once', async () => {
    const calls: string[] = [];
    const settled: string[] = [];
    let running = 0;
    let maxRunning = 0;
    const refusal = { code: 'SIGN_ENVELOPE_NOT_ACTIVE' };
    const results = await runPerEnvelope(
      [uid(1), uid(2), uid(3), uid(1)],
      async (id) => {
        running += 1;
        maxRunning = Math.max(maxRunning, running);
        calls.push(id);
        await Promise.resolve();
        running -= 1;
        if (id === uid(2)) throw refusal;
        return { envelopeId: id };
      },
      (id, outcome) => settled.push(`${id}:${String(outcome.ok)}`),
    );
    expect(calls).toEqual([uid(1), uid(2), uid(3)]);
    expect(maxRunning).toBe(1);
    expect(settled).toEqual([`${uid(1)}:true`, `${uid(2)}:false`, `${uid(3)}:true`]);
    expect(results[uid(1)]).toEqual({ ok: true });
    expect(results[uid(2)]).toEqual({ ok: false, error: refusal });
    expect(results[uid(3)]).toEqual({ ok: true });
    expect(Object.keys(results)).toHaveLength(3);
  });

  it('selects explicitly and batches only the selected contracts still listed, in list order', () => {
    const rows = [{ envelopeId: uid(1) }, { envelopeId: uid(2) }, { envelopeId: uid(3) }];
    let selection: ReadonlySet<string> = new Set();
    selection = toggleExpiringSelection(selection, uid(3));
    selection = toggleExpiringSelection(selection, uid(1));
    expect(selectedExpiringIds(selection, rows)).toEqual([uid(1), uid(3)]);
    selection = toggleExpiringSelection(selection, uid(3));
    expect(selectedExpiringIds(selection, rows)).toEqual([uid(1)]);
    // A selected contract that left the list drops out of the batch.
    expect(selectedExpiringIds(new Set([uid(9), uid(2)]), rows)).toEqual([uid(2)]);
    const shown = rows.slice(0, 2).map((row) => row.envelopeId);
    const all = toggleAllExpiringSelection(new Set([uid(3)]), shown);
    expect([...all].sort()).toEqual([uid(1), uid(2), uid(3)]);
    expect([...toggleAllExpiringSelection(all, shown)]).toEqual([uid(3)]);
    expect([...toggleAllExpiringSelection(new Set(), [])]).toEqual([]);
  });
});

describe('expiring links: copy-only nudges', () => {
  it('builds the deterministic VI and EN nudges without a link or dashes', () => {
    const row = makeRow();
    const signer = makeSigner();
    const viText = buildExpiringNudge(row, signer, 'vi');
    expect(viText).toBe(
      [
        'Chào Chị Lan,',
        'Hợp đồng "Hợp đồng thiết kế logo" sẽ hết hạn ký lúc 12:00 11/12/2026 (còn khoảng 24 giờ). Anh/chị mở lời mời ký bên em đã gửi trước đó và ký giúp bên em trước thời hạn nhé. Nếu cần thêm thời gian, anh/chị báo để bên em gia hạn.',
        'Em cảm ơn!',
      ].join('\n'),
    );
    const enText = buildExpiringNudge(row, signer, 'en');
    expect(enText).toBe(
      [
        'Hi Chị Lan,',
        'The contract "Hợp đồng thiết kế logo" can be signed until 12:00 11/12/2026 (about 24 hours left). Please open the signing invitation we sent earlier and sign before then. If you need more time, let us know and we will extend it.',
        'Thank you!',
      ].join('\n'),
    );
    for (const text of [viText, enText]) {
      expect(text).not.toMatch(DASHES);
      expect(text).not.toMatch(/https?:/);
    }
  });

  it('falls back to a neutral greeting and title', () => {
    const row = makeRow({ title: '' });
    const signer = makeSigner({ name: '' });
    expect(buildExpiringNudge(row, signer, 'vi').startsWith('Chào anh/chị,\nHợp đồng "hợp đồng" sẽ hết hạn')).toBe(true);
    expect(buildExpiringNudge(row, signer, 'en').startsWith('Hello,\nThe contract "the contract" can be signed')).toBe(true);
  });

  it('drops link sentences from a Vy draft and always adds the deterministic deadline', () => {
    const row = makeRow();
    const signer = makeSigner();
    expect(stripExpiringLinkSentences('Chào chị Lan. Chị bấm vào liên kết bên dưới để ký. Cảm ơn chị!')).toBe(
      'Chào chị Lan. Cảm ơn chị!',
    );
    expect(stripExpiringLinkSentences('Please click the button below. Thanks!')).toBe('Thanks!');
    // A sentence carrying a web address is dropped too, so no address reaches the copied Zalo text.
    expect(stripExpiringLinkSentences('Chào chị Lan. Ký tại https://example.test/s/abc nhé. Cảm ơn chị!')).toBe(
      'Chào chị Lan. Cảm ơn chị!',
    );
    expect(stripExpiringLinkSentences('Hi Lan. Open www.example.test to sign. Thanks!')).toBe('Hi Lan. Thanks!');
    expect(expiringDeadlineNote(row, 'vi')).toBe('Hạn ký hợp đồng "Hợp đồng thiết kế logo": 12:00 11/12/2026 (còn khoảng 24 giờ).');
    expect(expiringDeadlineNote(row, 'en')).toBe(
      'Signing deadline for "Hợp đồng thiết kế logo": 12:00 11/12/2026 (about 24 hours left).',
    );
    expect(composeVyExpiringNudge('Chào chị Lan, chị ký giúp em nhé. Mở đường link để ký.', row, signer, 'vi')).toBe(
      'Chào chị Lan, chị ký giúp em nhé.\n\nHạn ký hợp đồng "Hợp đồng thiết kế logo": 12:00 11/12/2026 (còn khoảng 24 giờ).',
    );
    // A draft that only points at the link falls back to the template.
    expect(composeVyExpiringNudge('Mở đường link để ký.', row, signer, 'vi')).toBe(buildExpiringNudge(row, signer, 'vi'));
    expect(composeVyExpiringNudge('', row, signer, 'en')).toBe(buildExpiringNudge(row, signer, 'en'));
  });
});

describe('SignExpiringLinksView SSR rendering and i18n parity', () => {
  const items = [
    makeItem(1, 40, { expiresAt: inHours(5) }),
    makeItem(2, 41, { expiresAt: inHours(30), signerStatus: 'viewed', hasEmail: false, deliveryMode: 'link' }),
  ];
  const queue = buildExpiringLinksQueue({ items, nowMs: NOW_MS, windowHours: 72 });

  it('lists the contracts with time left, deadline and pending signers, and gives writers the actions', () => {
    const html = renderWith(
      <SignExpiringLinksView
        queue={queue}
        onWindowChange={() => undefined}
        canExtendRow={(row) => row.envelopeId === uid(40)}
        onExtend={() => undefined}
        onRemind={() => undefined}
        selection={new Set([uid(40)])}
        onToggleSelect={() => undefined}
        onToggleAll={() => undefined}
        results={{ [uid(41)]: { action: 'remind', ok: true, message: 'Đã gửi nhắc.' } }}
        nowMs={NOW_MS}
      />,
    );
    expect(html).toContain('data-testid="sign-expiring-summary"');
    expect(html).toContain('2 hợp đồng có link ký hết hạn trong 72 giờ tới, sắp hết hạn nhất trước.');
    expect(html.indexOf(`sign-expiring-row-${uid(40)}`)).toBeLessThan(html.indexOf(`sign-expiring-row-${uid(41)}`));
    expect(html).toContain('Còn 5 giờ');
    expect(html).toContain('Còn 30 giờ');
    expect(html).toContain('Hết hạn lúc 17:00 10/12/2026');
    expect(html).toContain('Chị Lan 1');
    expect(html).toContain('chưa mở');
    expect(html).toContain('đã mở, chưa ký');
    expect(html).toContain('không có email, nhắc qua Zalo');
    expect(html).toContain(`sign-expiring-extend-3-${uid(40)}`);
    expect(html).toContain(`sign-expiring-extend-7-${uid(40)}`);
    expect(html).not.toContain(`sign-expiring-extend-3-${uid(41)}`);
    expect(html).toContain(`sign-expiring-extend-note-${uid(41)}`);
    expect(html).toContain(`sign-expiring-remind-${uid(40)}`);
    expect(html).toContain(`sign-expiring-remind-${uid(41)}`);
    expect(html).toContain('Gia hạn Hợp đồng 40 thêm 3 ngày');
    expect(html).toContain('Chọn Hợp đồng 40');
    expect(html).toContain('data-testid="sign-expiring-batch"');
    expect(html).toContain('Đã chọn 1 hợp đồng');
    expect(html).toContain('Gia hạn +3 ngày cho 1 hợp đồng');
    expect(html).toContain('Nhắc 1 hợp đồng');
    expect(html).toContain('Đã gửi nhắc.');
    expect(html).toContain(`sign-expiring-compose-${uid(40)}`);
    expect(html).toContain('min-h-11');
  });

  it('gives viewers no extend, remind, selection or batch controls', () => {
    const html = renderWith(<SignExpiringLinksView queue={queue} onWindowChange={() => undefined} />);
    expect(html).not.toContain('sign-expiring-extend-');
    expect(html).not.toContain('sign-expiring-remind-');
    expect(html).not.toContain('sign-expiring-batch');
    expect(html).not.toContain('Chọn Hợp đồng');
    expect(html).toContain(`sign-expiring-compose-${uid(40)}`);
  });

  it('shows the result of every contract in the last run, also after they left the list', () => {
    const html = renderWith(
      <SignExpiringLinksView
        queue={queue}
        onWindowChange={() => undefined}
        lastRun={{
          action: 'extend',
          days: 3,
          entries: [
            { envelopeId: uid(60), title: 'Hợp đồng đã gia hạn', ok: true, message: 'Đã gia hạn thêm 3 ngày.' },
            { envelopeId: uid(61), title: 'Hợp đồng bị từ chối', ok: false, message: 'Không làm được: lỗi' },
          ],
        }}
      />,
    );
    expect(html).toContain('role="status"');
    expect(html).toContain('Gia hạn +3 ngày: 1/2 hợp đồng thành công.');
    expect(html).toContain('Hợp đồng đã gia hạn: Đã gia hạn thêm 3 ngày.');
    expect(html).toContain('Hợp đồng bị từ chối: Không làm được: lỗi');
  });

  it('pages the rows and shows the empty, error, loading and cut-off states', () => {
    const many = buildExpiringLinksQueue({
      items: Array.from({ length: 7 }, (_, index) => makeItem(index + 1, 70 + index, { expiresAt: inHours(index + 1) })),
      nowMs: NOW_MS,
      windowHours: 72,
    });
    const paged = renderWith(<SignExpiringLinksView queue={many} onWindowChange={() => undefined} onShowMore={() => undefined} />);
    expect(paged.match(/data-testid="sign-expiring-row-/g)).toHaveLength(5);
    expect(paged).toContain('data-testid="sign-expiring-more"');
    expect(paged).toContain('Xem thêm 2 hợp đồng');

    const empty = buildExpiringLinksQueue({ items: [], nowMs: NOW_MS, windowHours: 168 });
    const emptyHtml = renderWith(<SignExpiringLinksView queue={empty} onWindowChange={() => undefined} />);
    expect(emptyHtml).toContain('data-testid="sign-expiring-empty"');
    expect(emptyHtml).toContain('Không có link ký nào hết hạn trong 7 ngày tới');
    expect(emptyHtml).toContain('aria-pressed="true"');
    expect(renderWith(<SignExpiringLinksView queue={empty} onWindowChange={() => undefined} isError />)).toContain(
      'data-testid="sign-expiring-error"',
    );
    expect(renderWith(<SignExpiringLinksView queue={empty} onWindowChange={() => undefined} isLoading />)).toContain(
      'data-testid="sign-expiring-loading"',
    );
    expect(renderWith(<SignExpiringLinksView queue={queue} onWindowChange={() => undefined} truncated />)).toContain(
      'data-testid="sign-expiring-truncated"',
    );
  });

  it('renders in English', () => {
    const html = renderWith(<SignExpiringLinksView queue={queue} onWindowChange={() => undefined} />, 'en');
    expect(html).toContain('2 contracts have signing links expiring in the next 72 hours, soonest first.');
    expect(html).toContain('5 hours left');
    expect(html).toContain('Expires at 17:00 10/12/2026');
  });

  it('mounts the panel open and loading, with no Vy control when the draft API is missing', () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const html = renderWith(
      <QueryClientProvider client={client}>
        <SignExpiringLinksPanel slug="demo" canWriteSign canAskVy canManageEnvelope={() => true} />
      </QueryClientProvider>,
    );
    expect(html).toContain('data-testid="sign-expiring-panel"');
    expect(html).toContain('Link ký sắp hết hạn');
    expect(html).toContain('data-testid="sign-expiring-loading"');
    expect(html).toContain('aria-expanded="true"');
    expect(html).not.toContain('sign-expiring-vy-');
  });

  it('keeps the VI and EN blocks in parity, free of em or en dashes, right after closedRecovery', () => {
    const viBlock = vi.sign.expiringLinks as Record<string, string>;
    const enBlock = en.sign.expiringLinks as Record<string, string>;
    expect(Object.keys(viBlock).sort()).toEqual(Object.keys(enBlock).sort());
    for (const value of [...Object.values(viBlock), ...Object.values(enBlock)]) {
      expect(value).not.toMatch(DASHES);
      expect(value.trim().length).toBeGreaterThan(0);
    }
    const viKeys = Object.keys(vi.sign);
    expect(viKeys.indexOf('expiringLinks')).toBe(viKeys.indexOf('closedRecovery') + 1);
  });
});

describe('SignExpiringLinksPanel confirm -> onExtend/onRemind fallback, per-row errors, and selection (#8588)', () => {
  const domHarness = createScopedDomHarness();

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    vitest.clearAllMocks();
    mockSignApi.getSignerProgress.mockImplementation(() => new Promise(() => undefined));
  });

  function byTestId(container: FakeDomNode, testId: string): FakeDomNode | null {
    return container.querySelector(`[data-testid="${testId}"]`);
  }

  async function flushAsync(turns = 4): Promise<void> {
    for (let i = 0; i < turns; i += 1) {
      await act(async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      });
    }
  }

  async function mountPanel(client: QueryClient) {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
            <SignExpiringLinksPanel slug="demo" canWriteSign canManageEnvelope={() => true} />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });
    await flushAsync();
    return { container };
  }

  it('surfaces the truncation alert when scanTruncated is true even when expiring_soon equals items.length', async () => {
    const liveExpiresAt = new Date(Date.now() + 8 * HOUR).toISOString();
    const envA = uid(301);
    mockSignApi.getSignerProgress.mockResolvedValue({
      expiringWithinHours: 72,
      scanTruncated: true,
      counts: { all: 1, not_opened: 0, opened_not_signed: 0, expiring_soon: 1, signed: 0 },
      items: [makeItem(1, 301, { expiresAt: liveExpiresAt })],
    });
    mockSignApi.getEnvelope.mockResolvedValue({
      envelope: { id: envA, version: 2, sourceKind: 'standalone' },
    });

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { container } = await mountPanel(client);
    expect(byTestId(container, 'sign-expiring-truncated')).not.toBeNull();
    expect(byTestId(container, `sign-expiring-row-${envA}`)).not.toBeNull();
  });

  it('reads expectedVersion via fallback getEnvelope when detail failed to load, then reuses the version returned by extend', async () => {
    const liveExpiresAt = new Date(Date.now() + 12 * HOUR).toISOString();
    const envA = uid(310);
    mockSignApi.getSignerProgress.mockResolvedValue({
      expiringWithinHours: 72,
      scanTruncated: false,
      counts: { all: 1, not_opened: 0, opened_not_signed: 0, expiring_soon: 1, signed: 0 },
      items: [makeItem(1, 310, { expiresAt: liveExpiresAt })],
    });
    // Initial background detail query rejects, leaving versions[envA] undefined; fallback read inside run() resolves v7.
    // Subsequent background refetch after invalidateQueries still returns stale v7, so the second extend proves reuse of v8.
    mockSignApi.getEnvelope
      .mockRejectedValueOnce(new Error('temporary detail failure'))
      .mockResolvedValue({ envelope: { id: envA, version: 7, sourceKind: 'standalone' } });
    mockSignApi.extendEnvelopeExpiry
      .mockResolvedValueOnce({
        envelopeId: envA,
        version: 8,
        expiresAt: liveExpiresAt,
        autoRemindBeforeExpiry: true,
      })
      .mockResolvedValueOnce({
        envelopeId: envA,
        version: 9,
        expiresAt: liveExpiresAt,
        autoRemindBeforeExpiry: true,
      });

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { container } = await mountPanel(client);

    // 1st extend (+3 days): triggers fallback getEnvelope(envA) -> sends expectedVersion: 7 -> stores returned version 8.
    const extend3 = byTestId(container, `sign-expiring-extend-3-${envA}`);
    expect(extend3).not.toBeNull();
    await act(async () => {
      extend3?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    const confirmOk1 = byTestId(container, 'sign-expiring-confirm-ok');
    expect(confirmOk1).not.toBeNull();
    await act(async () => {
      confirmOk1?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flushAsync();

    expect(mockSignApi.getEnvelope).toHaveBeenCalledWith(envA);
    expect(mockSignApi.extendEnvelopeExpiry).toHaveBeenNthCalledWith(1, {
      envelopeId: envA,
      addDays: 3,
      expectedVersion: 7,
    });
    expect(byTestId(container, `sign-expiring-result-${envA}`)?.textContent).toContain('Đã gia hạn thêm 3 ngày.');

    // 2nd extend (+7 days): detail query still has v7, but extendedVersionsRef holds v8 -> sends expectedVersion: 8.
    const extend7 = byTestId(container, `sign-expiring-extend-7-${envA}`);
    await act(async () => {
      extend7?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    const confirmOk2 = byTestId(container, 'sign-expiring-confirm-ok');
    await act(async () => {
      confirmOk2?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flushAsync();

    expect(mockSignApi.extendEnvelopeExpiry).toHaveBeenNthCalledWith(2, {
      envelopeId: envA,
      addDays: 7,
      expectedVersion: 8,
    });
  });

  it('runs batch confirm -> onExtend and onRemind, shows per-row error messages, and keeps only failed contracts selected', async () => {
    const liveSoon = new Date(Date.now() + 6 * HOUR).toISOString();
    const liveLater = new Date(Date.now() + 18 * HOUR).toISOString();
    const envOk = uid(320);
    const envFail = uid(321);

    mockSignApi.getSignerProgress.mockResolvedValue({
      expiringWithinHours: 72,
      scanTruncated: false,
      counts: { all: 2, not_opened: 0, opened_not_signed: 0, expiring_soon: 2, signed: 0 },
      items: [
        makeItem(1, 320, { expiresAt: liveSoon }),
        makeItem(2, 321, { expiresAt: liveLater }),
      ],
    });
    mockSignApi.getEnvelope.mockImplementation(async (id: string) => ({
      envelope: { id, version: 4, sourceKind: 'standalone' },
    }));
    mockSignApi.extendEnvelopeExpiry.mockImplementation(async (input: { envelopeId: string }) => {
      if (input.envelopeId === envFail) {
        throw { code: 'SIGN_VERSION_CONFLICT' };
      }
      return {
        envelopeId: input.envelopeId,
        version: 5,
        expiresAt: liveSoon,
        autoRemindBeforeExpiry: true,
      };
    });

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { container } = await mountPanel(client);

    // Select all 2 contracts and open batch extend (+3 days) confirmation.
    const selectAll = byTestId(container, 'sign-expiring-select-all');
    expect(selectAll).not.toBeNull();
    await act(async () => {
      selectAll?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(byTestId(container, 'sign-expiring-selected-count')?.textContent).toContain('Đã chọn 2 hợp đồng');

    const batchExtend3 = byTestId(container, 'sign-expiring-batch-extend-3');
    await act(async () => {
      batchExtend3?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(byTestId(container, `sign-expiring-confirm-item-${envOk}`)).not.toBeNull();
    expect(byTestId(container, `sign-expiring-confirm-item-${envFail}`)).not.toBeNull();

    const confirmExtendOk = byTestId(container, 'sign-expiring-confirm-ok');
    await act(async () => {
      confirmExtendOk?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flushAsync();

    // Per-row outcomes and mapped error wording.
    expect(byTestId(container, `sign-expiring-result-${envOk}`)?.textContent).toContain('Đã gia hạn thêm 3 ngày.');
    expect(byTestId(container, `sign-expiring-result-${envFail}`)?.textContent).toContain(
      vi.sign.expiringLinks.errorVersionConflict,
    );
    expect(byTestId(container, 'sign-expiring-run-summary')?.textContent).toContain(
      'Gia hạn +3 ngày: 1/2 hợp đồng thành công.',
    );

    // Succeeded contract leaves selection; failed contract stays selected for immediate retry.
    expect(byTestId(container, 'sign-expiring-selected-count')?.textContent).toContain('Đã chọn 1 hợp đồng');
    expect(byTestId(container, `sign-expiring-select-${envOk}`)?.getAttribute('aria-checked')).toBe('false');
    expect(byTestId(container, `sign-expiring-select-${envFail}`)?.getAttribute('aria-checked')).toBe('true');

    // Now select all again and run batch confirm -> onRemind where envOk succeeds and envFail is rate-limited.
    mockSignApi.remindEnvelope.mockImplementation(async (envelopeId: string) => {
      if (envelopeId === envFail) {
        throw { code: 'SIGN_REMIND_RATE_LIMITED' };
      }
      return { remindedCount: 1 };
    });

    await act(async () => {
      selectAll?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(byTestId(container, 'sign-expiring-selected-count')?.textContent).toContain('Đã chọn 2 hợp đồng');

    const batchRemind = byTestId(container, 'sign-expiring-batch-remind');
    await act(async () => {
      batchRemind?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    const confirmRemindOk = byTestId(container, 'sign-expiring-confirm-ok');
    await act(async () => {
      confirmRemindOk?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flushAsync();

    expect(mockSignApi.remindEnvelope).toHaveBeenCalledWith(envOk);
    expect(mockSignApi.remindEnvelope).toHaveBeenCalledWith(envFail);
    expect(byTestId(container, `sign-expiring-result-${envOk}`)?.textContent).toContain('Đã gửi nhắc.');
    expect(byTestId(container, `sign-expiring-result-${envFail}`)?.textContent).toContain(
      vi.sign.expiringLinks.errorRateLimited,
    );
    expect(byTestId(container, 'sign-expiring-run-summary')?.textContent).toContain(
      'Nhắc: 1/2 hợp đồng thành công.',
    );
    expect(byTestId(container, 'sign-expiring-selected-count')?.textContent).toContain('Đã chọn 1 hợp đồng');
    expect(byTestId(container, `sign-expiring-select-${envOk}`)?.getAttribute('aria-checked')).toBe('false');
    expect(byTestId(container, `sign-expiring-select-${envFail}`)?.getAttribute('aria-checked')).toBe('true');
  });
});
