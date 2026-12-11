// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for eSign Wave 10 Package AI / Slice 51 (#8053):
//   - Pure kiosk queue state machine (filterKioskEligibleEnvelopes, pickNextDueSigner, reducers, summary)
//   - Confidential Zalo summary redaction for hr_contract and meeting_minutes
//   - SignCounterKioskQueueDialog SSR rendering and in-person auth-isolation checks
//   - VI/EN i18n parity and zero em/en dashes
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import {
  KIOSK_QUEUE_MAX_ITEMS,
  advanceToNextPending,
  buildKioskQueueZaloSummary,
  filterKioskEligibleEnvelopes,
  initQueue,
  markStepSigned,
  markStepSkipped,
  pickNextDueSigner,
  summarizeKioskQueue,
  type KioskQueueEnvelopeInput,
} from '../src/lib/sign-kiosk-queue.ts';

const clientMocks = vi.hoisted(() => ({
  getEnvelope: vi.fn(),
  startInPerson: vi.fn(),
  inPersonStatus: vi.fn(),
}));

vi.mock('@ludy/ui/components/dialog', async () => {
  const { createElement } = await import('react');
  const wrap =
    (tag: string) =>
    ({ children, className, ...rest }: { children?: ReactNode | undefined; className?: string } & Record<string, unknown>) =>
      createElement(
        tag,
        {
          ...(className ? { className } : {}),
          ...(typeof rest['data-testid'] === 'string' ? { 'data-testid': rest['data-testid'] } : {}),
        },
        children,
      );
  return {
    Dialog: ({ open = true, children }: { open?: boolean; children?: ReactNode }) =>
      open ? createElement('div', { 'data-slot': 'dialog' }, children) : null,
    DialogClose: wrap('button'),
    DialogContent: wrap('div'),
    DialogDescription: wrap('p'),
    DialogFooter: wrap('div'),
    DialogHeader: wrap('div'),
    DialogTitle: wrap('h2'),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  return {
    orpc: {},
    queryClient: new QC(),
    client: {
      sign: {
        envelope: {
          get: clientMocks.getEnvelope,
        },
        signer: {
          start_in_person: clientMocks.startInPerson,
          in_person_status: clientMocks.inPersonStatus,
        },
      },
    },
    getCurrentOrg: () => 'acme',
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    isStepUpRequired: () => false,
    apiFetch: vi.fn(),
    fetchFile: vi.fn(),
    uploadFiles: vi.fn(),
  };
});

const { SignCounterKioskQueueDialog } = await import(
  '../src/components/sign/sign-counter-kiosk-queue-dialog.tsx'
);

function renderLocale(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  return renderToStaticMarkup(
    <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
      {node}
    </IntlProvider>,
  );
}

afterEach(() => {
  vi.clearAllMocks();
});

describe('Slice 51: filterKioskEligibleEnvelopes & pickNextDueSigner (#8053)', () => {
  it('filters sent/in_progress envelopes, deduplicates by id, and caps at maxItems', () => {
    const items: KioskQueueEnvelopeInput[] = [
      { id: 'env-1', title: 'Draft contract', status: 'draft', sourceKind: 'standalone' },
      { id: 'env-2', title: 'Sent contract', status: 'sent', sourceKind: 'standalone' },
      { id: 'env-2', title: 'Duplicate sent', status: 'sent', sourceKind: 'standalone' },
      { id: 'env-3', title: 'In-progress contract', status: 'in_progress', sourceKind: 'quote' },
      { id: 'env-4', title: 'Completed contract', status: 'completed', sourceKind: 'standalone' },
      { id: 'env-5', title: 'Voided contract', status: 'voided', sourceKind: 'standalone' },
    ];

    const filtered = filterKioskEligibleEnvelopes(items);
    expect(filtered.map((i) => i.id)).toEqual(['env-2', 'env-3']);

    const many: KioskQueueEnvelopeInput[] = Array.from({ length: 15 }, (_, idx) => ({
      id: `env-${idx}`,
      title: `Contract ${idx}`,
      status: 'sent',
      sourceKind: 'standalone',
    }));
    expect(filterKioskEligibleEnvelopes(many)).toHaveLength(KIOSK_QUEUE_MAX_ITEMS);
    expect(filterKioskEligibleEnvelopes(many, 3)).toHaveLength(3);
  });

  it('picks lowest routingOrder due signer excluding cc and non-due statuses', () => {
    const signers = [
      { id: 's-cc', name: 'CC Person', status: 'pending', routingOrder: 0, signerRole: 'cc' },
      { id: 's-signed', name: 'Done Signer', status: 'signed', routingOrder: 1, signerRole: 'signer' },
      { id: 's-later', name: 'Third Signer', status: 'pending', routingOrder: 3, signerRole: 'signer' },
      { id: 's-due', name: 'Second Signer', status: 'viewed', routingOrder: 2, signerRole: 'signer' },
      { id: 's-wait', name: 'Waiting Signer', status: 'waiting', routingOrder: 1, signerRole: 'signer' },
    ];
    expect(pickNextDueSigner(signers)?.id).toBe('s-due');

    const onlyCcOrSigned = [
      { id: 's-1', name: 'CC', status: 'sent', routingOrder: 1, role: 'cc' },
      { id: 's-2', name: 'Done', status: 'signed', routingOrder: 2, role: 'signer' },
    ];
    expect(pickNextDueSigner(onlyCcOrSigned)).toBeNull();
  });
});

describe('Slice 51: kiosk queue reducers and summary (#8053)', () => {
  const sampleEnvelopes: KioskQueueEnvelopeInput[] = [
    { id: 'e1', title: 'Hợp đồng dịch vụ A', status: 'sent', sourceKind: 'standalone' },
    { id: 'e2', title: 'Hợp đồng lao động bí mật', status: 'in_progress', sourceKind: 'hr_contract' },
    { id: 'e3', title: 'Phụ lục bàn giao C', status: 'sent', sourceKind: 'quote' },
  ];

  it('initializes, marks signed/skipped, advances across pending steps, and summarizes accurately', () => {
    let state = initQueue(sampleEnvelopes);
    expect(state.steps).toHaveLength(3);
    expect(state.currentIndex).toBe(0);
    expect(state.finished).toBe(false);

    // Mark step 1 signed and advance to step 2.
    state = markStepSigned(state, 'e1', {
      signedByName: 'Nguyễn Văn A',
      certificateCode: 'CERT-101',
      verifyUrl: 'https://app.ludy.vn/-/sign/verify#code=CERT-101',
    });
    expect(state.steps[0]?.status).toBe('signed');
    expect(state.steps[0]?.certificateCode).toBe('CERT-101');

    state = advanceToNextPending(state);
    expect(state.currentIndex).toBe(1);
    expect(state.finished).toBe(false);

    // Skip step 2 -> automatically moves to step 3.
    state = markStepSkipped(state, 'e2');
    expect(state.steps[1]?.status).toBe('skipped');
    expect(state.currentIndex).toBe(2);
    expect(state.finished).toBe(false);

    // Mark step 3 signed and advance -> no pending left -> finished.
    state = markStepSigned(state, 'e3');
    state = advanceToNextPending(state);
    expect(state.finished).toBe(true);

    const summary = summarizeKioskQueue(state);
    expect(summary).toEqual({
      total: 3,
      signed: 2,
      skipped: 1,
      pending: 0,
      completedAll: false,
    });
  });

  it('redacts confidential hr_contract and meeting_minutes titles and verify links in Zalo summary', () => {
    let state = initQueue([
      { id: 'e1', title: 'Hợp đồng mua bán thiết bị', status: 'sent', sourceKind: 'standalone' },
      { id: 'e2', title: 'Hợp đồng lương CEO 200M', status: 'sent', sourceKind: 'hr_contract' },
      { id: 'e3', title: 'Biên bản họp HĐQT kín', status: 'in_progress', sourceKind: 'meeting_minutes' },
    ]);
    state = markStepSigned(state, 'e1', {
      certificateCode: 'CERT-SAFE',
      verifyUrl: 'https://app.ludy.vn/-/sign/verify#code=CERT-SAFE',
    });
    state = markStepSigned(state, 'e2', {
      certificateCode: 'CERT-SECRET-HR',
      verifyUrl: 'https://app.ludy.vn/-/sign/verify#code=CERT-SECRET-HR',
    });
    state = markStepSigned(state, 'e3', {
      certificateCode: 'CERT-SECRET-MIN',
      verifyUrl: 'https://app.ludy.vn/-/sign/verify#code=CERT-SECRET-MIN',
    });

    // markStepSigned must strip confidential cert/verifyUrl before storage too.
    expect(state.steps[1]?.certificateCode).toBeNull();
    expect(state.steps[1]?.verifyUrl).toBeNull();
    expect(state.steps[2]?.certificateCode).toBeNull();

    const viSummary = buildKioskQueueZaloSummary({ steps: state.steps, locale: 'vi' });
    expect(viSummary.redactedCount).toBe(2);
    expect(viSummary.text).toContain('Hợp đồng mua bán thiết bị');
    expect(viSummary.text).toContain('CERT-SAFE');
    expect(viSummary.text).not.toContain('Hợp đồng lương CEO 200M');
    expect(viSummary.text).not.toContain('Biên bản họp HĐQT kín');
    expect(viSummary.text).not.toContain('CERT-SECRET-HR');
    expect(viSummary.text).not.toContain('CERT-SECRET-MIN');

    const enSummary = buildKioskQueueZaloSummary({ steps: state.steps, locale: 'en' });
    expect(enSummary.redactedCount).toBe(2);
    expect(enSummary.text).toContain('Confidential document #2: Signed');
    expect(enSummary.text).not.toContain('200M');
  });
});

describe('Slice 51: SignCounterKioskQueueDialog rendering & auth isolation (#8053)', () => {
  const sampleEnvelopes: KioskQueueEnvelopeInput[] = [
    { id: 'e1', title: 'Hợp đồng số 1', status: 'sent', sourceKind: 'standalone' },
    { id: 'e2', title: 'Hợp đồng số 2', status: 'in_progress', sourceKind: 'quote' },
    { id: 'e3', title: 'Bản nháp không hiện', status: 'draft', sourceKind: 'standalone' },
  ];

  it('renders setup view with only eligible contracts when skipSetup is false', () => {
    const html = renderLocale(
      <SignCounterKioskQueueDialog
        open
        onOpenChange={() => {}}
        envelopes={sampleEnvelopes}
        skipSetup={false}
      />,
      'vi',
    );
    expect(html).toContain('data-testid="sign-counter-kiosk-queue-dialog"');
    expect(html).toContain('data-testid="sign-kiosk-setup-view"');
    expect(html).toContain('Hợp đồng số 1');
    expect(html).toContain('Hợp đồng số 2');
    expect(html).not.toContain('Bản nháp không hiện');
  });

  it('renders active view immediately with step badge and mode switcher when skipSetup is true', () => {
    const html = renderLocale(
      <SignCounterKioskQueueDialog
        open
        onOpenChange={() => {}}
        envelopes={sampleEnvelopes}
        skipSetup
      />,
      'vi',
    );
    expect(html).toContain('data-testid="sign-kiosk-active-view"');
    expect(html).toContain('data-testid="sign-kiosk-step-badge"');
    expect(html).toContain('Bước 1 / 2');
    expect(html).toContain('data-testid="sign-kiosk-mode-qr-btn"');
    expect(html).toContain('data-testid="sign-kiosk-mode-screen-btn"');
    expect(html).toContain('role="progressbar"');
  });

  it('preserves strict in-person auth isolation in dialog source (no iframe, uses ?in_person=1 + noopener noreferrer)', () => {
    const dialogPath = fileURLToPath(
      new URL('../src/components/sign/sign-counter-kiosk-queue-dialog.tsx', import.meta.url),
    );
    const src = readFileSync(dialogPath, 'utf8');
    expect(src).toContain('buildInPersonSigningUrl');
    expect(src).toContain('target="_blank"');
    expect(src).toContain('rel="noopener noreferrer"');
    expect(src).not.toContain('<iframe');
    expect(src).not.toContain('markInPersonCeremonyIsolated');
  });

  it('maintains VI/EN i18n parity for sign.kioskQueue with zero em/en dashes', () => {
    const viQueue = viMessages.sign.kioskQueue as Record<string, string>;
    const enQueue = en.sign.kioskQueue as Record<string, string>;
    expect(Object.keys(viQueue).sort()).toEqual(Object.keys(enQueue).sort());
    for (const [key, val] of Object.entries(viQueue)) {
      expect(val.length, `vi.sign.kioskQueue.${key}`).toBeLessThanOrEqual(140);
      expect(val, `vi.sign.kioskQueue.${key}`).not.toMatch(/[—–]/);
    }
    for (const [key, val] of Object.entries(enQueue)) {
      expect(val.length, `en.sign.kioskQueue.${key}`).toBeLessThanOrEqual(140);
      expect(val, `en.sign.kioskQueue.${key}`).not.toMatch(/[—–]/);
    }
  });
});
