// SPDX-License-Identifier: AGPL-3.0-only
// SSR & unit tests for eSign Wave 7 / Package W / Slice 40 (#7963):
//   - Waiting tab inline segmented sub-view toggle ("Theo ho so | Theo nguoi ky")
//   - SignSignerProgressPanelView bucket filter chips, channel badges, 1-click remind button,
//     and auto-paused disabled state for signed signers
//   - VI/EN i18n parity for sign.signerProgress and commands.sign.envelope.signer_progress
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi as vitest } from 'vitest';
import type { SignEnvelopeSignerProgressResult } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';

vitest.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement: h } = await import('react');
  return {
    ...(await importOriginal<object>()),
    Link: ({
      children,
      to,
      params,
      ...rest
    }: {
      children?: ReactNode;
      to: string;
      params?: Record<string, string>;
      'data-testid'?: string;
    }) => {
      const resolved = params
        ? Object.entries(params).reduce((acc, [k, v]) => acc.replace(`$${k}`, v), to)
        : to;
      return h('a', { href: resolved, 'data-testid': rest['data-testid'] }, children);
    },
  };
});

vitest.mock('@ludy/ui/components/dialog', async () => {
  const { createElement: h } = await import('react');
  const wrap =
    (tag: string) =>
    ({ children, ...rest }: { children?: ReactNode | undefined } & Record<string, unknown>) =>
      h(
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
    DialogHeader: wrap('h2'),
    DialogTitle: wrap('h2'),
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
  const { QueryClient } = await import('@tanstack/react-query');
  return {
    queryClient: new QueryClient({ defaultOptions: { queries: { retry: false } } }),
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
    getCurrentOrg: () => 'demo',
  };
});

vitest.mock('../src/lib/sign-api.ts', () => ({
  signApi: {
    getSignerProgress: vitest.fn(),
    remindEnvelope: vitest.fn(),
  },
}));

import {
  SignSignerProgressPanelView,
  WaitingViewToggle,
} from '../src/components/sign-signer-progress-panel.tsx';

function renderVi(node: ReactNode): string {
  return renderToStaticMarkup(
    <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
      {node}
    </IntlProvider>,
  );
}

const SAMPLE_PROGRESS: SignEnvelopeSignerProgressResult = {
  expiringWithinHours: 72,
  counts: {
    all: 4,
    not_opened: 1,
    opened_not_signed: 1,
    expiring_soon: 1,
    signed: 1,
  },
  items: [
    {
      signerId: '01900000-0000-7000-8000-000000000001',
      envelopeId: '01900000-0000-7000-8000-000000000101',
      envelopeTitle: 'Hop dong Dich vu 2026',
      envelopeStatus: 'sent',
      signerName: 'Pham Thi Sap Het Han',
      signerEmail: 'expiring@example.com',
      signerRole: 'signer',
      signerStatus: 'pending',
      deliveryMode: 'email',
      bucket: 'expiring_soon',
      hasEmail: true,
      hasZalo: true,
      autoPaused: false,
      viewedAt: null,
      signedAt: null,
      lastRemindedAt: null,
      expiresAt: '2026-12-12T08:00:00.000Z',
    },
    {
      signerId: '01900000-0000-7000-8000-000000000002',
      envelopeId: '01900000-0000-7000-8000-000000000102',
      envelopeTitle: 'Bao gia Goi Pro',
      envelopeStatus: 'in_progress',
      signerName: 'Tran Thi Da Mo',
      signerEmail: 'opened@example.com',
      signerRole: 'signer',
      signerStatus: 'viewed',
      deliveryMode: 'link',
      bucket: 'opened_not_signed',
      hasEmail: false,
      hasZalo: true,
      autoPaused: false,
      viewedAt: '2026-12-10T06:00:00.000Z',
      signedAt: null,
      lastRemindedAt: '2026-12-10T09:00:00.000Z',
      expiresAt: '2026-12-20T08:00:00.000Z',
    },
    {
      signerId: '01900000-0000-7000-8000-000000000003',
      envelopeId: '01900000-0000-7000-8000-000000000102',
      envelopeTitle: 'Bao gia Goi Pro',
      envelopeStatus: 'in_progress',
      signerName: 'Nguyen Van Chua Mo',
      signerEmail: null,
      signerRole: 'signer',
      signerStatus: 'pending',
      deliveryMode: 'link',
      bucket: 'not_opened',
      hasEmail: false,
      hasZalo: false,
      autoPaused: false,
      viewedAt: null,
      signedAt: null,
      lastRemindedAt: null,
      expiresAt: null,
    },
    {
      signerId: '01900000-0000-7000-8000-000000000004',
      envelopeId: '01900000-0000-7000-8000-000000000102',
      envelopeTitle: 'Bao gia Goi Pro',
      envelopeStatus: 'in_progress',
      signerName: 'Le Van Da Ky',
      signerEmail: 'signed@example.com',
      signerRole: 'signer',
      signerStatus: 'signed',
      deliveryMode: 'email',
      bucket: 'signed',
      hasEmail: true,
      hasZalo: true,
      autoPaused: true,
      viewedAt: '2026-12-10T05:00:00.000Z',
      signedAt: '2026-12-10T07:00:00.000Z',
      lastRemindedAt: null,
      expiresAt: '2026-12-20T08:00:00.000Z',
    },
  ],
};

describe('SignSignerProgressPanel & WaitingViewToggle SSR (#7963)', () => {
  it('renders inline segmented sub-view toggle with active aria-pressed state', () => {
    const htmlEnvelopes = renderVi(
      <WaitingViewToggle value="envelopes" onChange={() => {}} />,
    );
    expect(htmlEnvelopes).toContain('data-testid="sign-waiting-view-toggle"');
    expect(htmlEnvelopes).toContain('Theo hồ sơ');
    expect(htmlEnvelopes).toContain('Theo người ký');
    expect(htmlEnvelopes).toMatch(
      /aria-pressed="true"[^>]*data-testid="sign-waiting-view-envelopes"/,
    );
    expect(htmlEnvelopes).toMatch(
      /aria-pressed="false"[^>]*data-testid="sign-waiting-view-signers"/,
    );

    const htmlSigners = renderVi(
      <WaitingViewToggle value="signers" onChange={() => {}} />,
    );
    expect(htmlSigners).toMatch(
      /aria-pressed="true"[^>]*data-testid="sign-waiting-view-signers"/,
    );
  });

  it('renders bucket filter chips, channel badges, envelope links, active remind buttons, and auto-paused disabled state for signed signers', () => {
    const html = renderVi(
      <SignSignerProgressPanelView
        slug="demo"
        canWriteSign={true}
        data={SAMPLE_PROGRESS}
        isLoading={false}
        isError={false}
        bucketFilter="all"
        onBucketFilterChange={() => {}}
        remindingSignerId={null}
        onRemind={() => {}}
      />,
    );

    // Filter chips with counts
    expect(html).toContain('Tất cả (4)');
    expect(html).toContain('Chưa mở (1)');
    expect(html).toContain('Đã mở chưa ký (1)');
    expect(html).toContain('Sắp hết hạn (1)');
    expect(html).toContain('Đã ký (1)');

    // Channel badges
    expect(html).toContain('data-testid="signer-channel-email-01900000-0000-7000-8000-000000000001"');
    expect(html).toContain('data-testid="signer-channel-zalo-01900000-0000-7000-8000-000000000001"');
    expect(html).toContain('data-testid="signer-channel-link-01900000-0000-7000-8000-000000000003"');

    // Envelope detail link
    expect(html).toContain('href="/o/demo/sign/envelopes/01900000-0000-7000-8000-000000000101"');

    // Auto-paused badge for signed signer
    expect(html).toContain('Tự động tạm dừng (đã ký)');
    expect(html).toContain('data-testid="signer-auto-paused-01900000-0000-7000-8000-000000000004"');

    // Remind button enabled for active signer, disabled for auto-paused signed signer
    const activeBtnMatch = html.match(
      /<button[^>]*data-testid="signer-remind-btn-01900000-0000-7000-8000-000000000001"[^>]*>/,
    );
    expect(activeBtnMatch?.[0]).toBeTruthy();
    expect(activeBtnMatch?.[0]).not.toMatch(/\sdisabled(?:=""|(?=\s|>))/);

    const signedBtnMatch = html.match(
      /<button[^>]*data-testid="signer-remind-btn-01900000-0000-7000-8000-000000000004"[^>]*>/,
    );
    expect(signedBtnMatch?.[0]).toBeTruthy();
    expect(signedBtnMatch?.[0]).toMatch(/\sdisabled(?:=""|(?=\s|>))/);
  });

  it('shows loading state when a signer reminder is in flight', () => {
    const html = renderVi(
      <SignSignerProgressPanelView
        slug="demo"
        canWriteSign={true}
        data={SAMPLE_PROGRESS}
        isLoading={false}
        isError={false}
        bucketFilter="expiring_soon"
        onBucketFilterChange={() => {}}
        remindingSignerId="01900000-0000-7000-8000-000000000001"
        onRemind={() => {}}
      />,
    );

    expect(html).toContain('Đang gửi...');
  });

  it('maintains VI and EN i18n parity for sign.signerProgress and command label', () => {
    const viKeys = Object.keys(vi.sign.signerProgress).sort();
    const enKeys = Object.keys(en.sign.signerProgress).sort();
    expect(viKeys).toEqual(enKeys);
    expect(viKeys.length).toBeGreaterThan(20);
    expect(vi.commands.sign.envelope.signer_progress.trim().length).toBeGreaterThan(0);
    expect(en.commands.sign.envelope.signer_progress.trim().length).toBeGreaterThan(0);
  });
});
