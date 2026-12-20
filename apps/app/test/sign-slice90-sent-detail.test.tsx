// SPDX-License-Identifier: AGPL-3.0-only
// Unit and SSR tests for eSign Slice 90 (#8934): Calm sent-envelope detail overview & mobile ceremony polish.
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';
import {
  buildSentProgressSummary,
  buildSentVyNudge,
  classifySentSignerStage,
  computeSentDeadlineInfo,
  isSentDetailHeroStatus,
  resolveSentPrimaryActions,
  resolveSentSignerTimestamp,
  type SignSentSignerInput,
} from '../src/lib/sign-sent-detail-summary.ts';
import { SignSentProgressHero } from '../src/components/sign/sign-sent-progress-hero.tsx';
import { SignCeremonyReadyView } from '../src/routes/sign-ceremony.tsx';
import type { PublicSignViewState } from '../src/lib/sign-api.ts';

vi.mock('../src/lib/api-base.ts', () => ({
  serverOrigin: () => 'http://localhost:8080',
  apiUrl: (path: string) => path,
  apiFetch: vi.fn(),
  apiErrorFromResponse: vi.fn(),
  retryWhileBusy: vi.fn(),
  getCurrentOrg: () => 'org-alpha',
}));

vi.mock('../src/components/sign/pdf-canvas-viewer.tsx', () => ({
  PdfCanvasViewer: () => <div data-testid="mock-pdf-viewer" />,
}));

const NOW_MS = Date.parse('2026-12-15T10:00:00.000Z');

const SAMPLE_SIGNERS: readonly SignSentSignerInput[] = [
  {
    id: 'signer-2',
    name: 'Tran Thi B',
    roleLabel: 'Giam doc',
    signerRole: 'signer',
    routingOrder: 2,
    status: 'viewed',
    viewedAt: '2026-12-15T09:15:00.000Z',
    signedAt: null,
    declinedAt: null,
    declineReason: null,
  },
  {
    id: 'signer-1',
    name: 'Nguyen Van A',
    roleLabel: 'Ben A',
    signerRole: 'signer',
    routingOrder: 1,
    status: 'signed',
    viewedAt: '2026-12-15T08:00:00.000Z',
    signedAt: '2026-12-15T08:10:00.000Z',
    declinedAt: null,
    declineReason: null,
  },
  {
    id: 'signer-3',
    name: 'Le Van C',
    roleLabel: 'Ke toan',
    signerRole: 'signer',
    routingOrder: 3,
    status: 'waiting',
    viewedAt: null,
    signedAt: null,
    declinedAt: null,
    declineReason: null,
  },
  {
    id: 'cc-1',
    name: 'Pham CC',
    roleLabel: null,
    signerRole: 'cc',
    routingOrder: 4,
    status: 'waiting',
    viewedAt: null,
    signedAt: null,
    declinedAt: null,
    declineReason: null,
  },
];

describe('sign-sent-detail-summary pure helpers (Slice 90, #8934)', () => {
  it('enables sent hero only for non-draft envelope statuses', () => {
    expect(isSentDetailHeroStatus('draft')).toBe(false);
    expect(isSentDetailHeroStatus('sent')).toBe(true);
    expect(isSentDetailHeroStatus('in_progress')).toBe(true);
    expect(isSentDetailHeroStatus('completed')).toBe(true);
    expect(isSentDetailHeroStatus('declined')).toBe(true);
    expect(isSentDetailHeroStatus('expired')).toBe(true);
    expect(isSentDetailHeroStatus('voided')).toBe(true);
  });

  it('classifies signer stages and resolves stage timestamps', () => {
    expect(classifySentSignerStage({ status: 'signed', viewedAt: '2026-12-15T08:00:00Z' })).toBe('signed');
    expect(classifySentSignerStage({ status: 'declined', viewedAt: '2026-12-15T08:00:00Z' })).toBe('declined');
    expect(classifySentSignerStage({ status: 'viewed', viewedAt: '2026-12-15T08:00:00Z' })).toBe('viewed');
    expect(classifySentSignerStage({ status: 'pending', viewedAt: '2026-12-15T08:00:00Z' })).toBe('viewed');
    expect(classifySentSignerStage({ status: 'waiting', viewedAt: null })).toBe('waiting');

    expect(
      resolveSentSignerTimestamp(
        { signedAt: '2026-12-15T08:10:00Z', viewedAt: '2026-12-15T08:00:00Z', declinedAt: null },
        'signed',
      ),
    ).toBe('2026-12-15T08:10:00Z');
    expect(
      resolveSentSignerTimestamp(
        { signedAt: null, viewedAt: '2026-12-15T08:00:00Z', declinedAt: '2026-12-15T08:30:00Z' },
        'declined',
      ),
    ).toBe('2026-12-15T08:30:00Z');
    expect(resolveSentSignerTimestamp({ signedAt: null, viewedAt: null, declinedAt: null }, 'waiting')).toBeNull();
  });

  it('computes deadline urgency buckets cleanly', () => {
    expect(computeSentDeadlineInfo({ status: 'completed', expiresAt: '2026-12-20T10:00:00Z', nowMs: NOW_MS }).kind).toBe(
      'completed',
    );
    expect(computeSentDeadlineInfo({ status: 'expired', expiresAt: '2026-12-14T10:00:00Z', nowMs: NOW_MS }).kind).toBe(
      'expired',
    );
    expect(computeSentDeadlineInfo({ status: 'voided', expiresAt: '2026-12-20T10:00:00Z', nowMs: NOW_MS }).kind).toBe(
      'none',
    );
    expect(computeSentDeadlineInfo({ status: 'sent', expiresAt: '2026-12-15T09:00:00Z', nowMs: NOW_MS }).kind).toBe(
      'expired',
    );
    expect(computeSentDeadlineInfo({ status: 'sent', expiresAt: '2026-12-15T16:00:00Z', nowMs: NOW_MS })).toMatchObject({
      kind: 'soon_hours',
      value: 6,
    });
    expect(computeSentDeadlineInfo({ status: 'sent', expiresAt: '2026-12-17T10:00:00Z', nowMs: NOW_MS })).toMatchObject({
      kind: 'soon_days',
      value: 2,
    });
    expect(computeSentDeadlineInfo({ status: 'sent', expiresAt: '2026-12-25T10:00:00Z', nowMs: NOW_MS })).toMatchObject({
      kind: 'normal_days',
      value: 10,
    });
  });

  it('builds sorted signer progress summary excluding CC from actionable counts', () => {
    const seqSummary = buildSentProgressSummary({
      status: 'in_progress',
      routingMode: 'sequential',
      expiresAt: '2026-12-16T04:00:00.000Z',
      signers: SAMPLE_SIGNERS,
      nowMs: NOW_MS,
    });

    expect(seqSummary.ccCount).toBe(1);
    expect(seqSummary.totalActionableCount).toBe(3);
    expect(seqSummary.signedCount).toBe(1);
    expect(seqSummary.viewedCount).toBe(1);
    expect(seqSummary.waitingCount).toBe(1);
    expect(seqSummary.progressPercent).toBe(33);
    expect(seqSummary.steps.map((s) => s.id)).toEqual(['signer-1', 'signer-2', 'signer-3']);
    expect(seqSummary.steps[0]?.isCurrentTurn).toBe(false);
    expect(seqSummary.steps[1]?.isCurrentTurn).toBe(true);
    expect(seqSummary.steps[2]?.isCurrentTurn).toBe(false);
    expect(seqSummary.nextPendingSigner?.id).toBe('signer-2');
    expect(seqSummary.deadline.kind).toBe('soon_hours');

    const parallelSummary = buildSentProgressSummary({
      status: 'in_progress',
      routingMode: 'parallel',
      expiresAt: null,
      signers: SAMPLE_SIGNERS,
      nowMs: NOW_MS,
    });
    expect(parallelSummary.steps[1]?.isCurrentTurn).toBe(true);
    expect(parallelSummary.steps[2]?.isCurrentTurn).toBe(true);
  });

  it('strictly gates write actions for viewer role while preserving downloads', () => {
    const viewerActions = resolveSentPrimaryActions({
      status: 'in_progress',
      canWriteSign: false,
      canRemindViaZalo: true,
      canCopyZaloReminder: true,
      canCopyLink: true,
      canExtendExpiry: true,
      hasDownloadablePdf: true,
    });
    expect(viewerActions).toEqual({
      showRemindZalo: false,
      showCopyLink: false,
      showExtendExpiry: false,
      showDownloadPdf: true,
      showDownloadDossier: true,
    });

    const writerActions = resolveSentPrimaryActions({
      status: 'in_progress',
      canWriteSign: true,
      canRemindViaZalo: true,
      canCopyZaloReminder: true,
      canCopyLink: true,
      canExtendExpiry: true,
      hasDownloadablePdf: true,
    });
    expect(writerActions).toEqual({
      showRemindZalo: true,
      showCopyLink: true,
      showExtendExpiry: true,
      showDownloadPdf: true,
      showDownloadDossier: true,
    });
  });

  it('builds deterministic Vy nudges and enforces confidential hr_contract and meeting_minutes guard', () => {
    const summary = buildSentProgressSummary({
      status: 'in_progress',
      routingMode: 'sequential',
      expiresAt: '2026-12-25T10:00:00.000Z',
      signers: SAMPLE_SIGNERS,
      nowMs: NOW_MS,
    });

    const viewedNudge = buildSentVyNudge({
      status: 'in_progress',
      envelopeTitle: 'Hop dong dich vu 2026',
      sourceKind: 'manual',
      summary,
      canWriteSign: true,
      canExtendExpiry: true,
      locale: 'vi',
    });
    expect(viewedNudge.kind).toBe('remind_viewed');
    expect(viewedNudge.targetSignerName).toBe('Tran Thi B');
    expect(viewedNudge.copyText).toContain('Tran Thi B');

    const viewerNudge = buildSentVyNudge({
      status: 'in_progress',
      envelopeTitle: 'Hop dong dich vu 2026',
      sourceKind: 'manual',
      summary,
      canWriteSign: false,
      canExtendExpiry: false,
      locale: 'vi',
    });
    expect(viewerNudge.copyText).toBeNull();

    const hrGuard = buildSentVyNudge({
      status: 'in_progress',
      envelopeTitle: 'HDLD Nguyen Van A',
      sourceKind: 'hr_contract',
      summary,
      canWriteSign: true,
      canExtendExpiry: true,
      locale: 'vi',
    });
    expect(hrGuard.kind).toBe('confidential_guard');
    expect(hrGuard.copyText).toBeNull();

    const minutesGuard = buildSentVyNudge({
      status: 'in_progress',
      envelopeTitle: 'Bien ban hop HDQT',
      sourceKind: 'meeting_minutes',
      summary,
      canWriteSign: true,
      canExtendExpiry: true,
      locale: 'en',
    });
    expect(minutesGuard.kind).toBe('confidential_guard');
    expect(minutesGuard.copyText).toBeNull();
  });
});

describe('SignSentProgressHero SSR (Slice 90, #8934)', () => {
  const renderHero = (override: Partial<Parameters<typeof SignSentProgressHero>[0]> = {}) =>
    renderToStaticMarkup(
      <IntlProvider locale="vi" messages={catalog('vi')}>
        <SignSentProgressHero
          orgSlug="org-alpha"
          envelopeId="env-1"
          envelopeTitle="Hop dong cung cap dich vu"
          status="in_progress"
          routingMode="sequential"
          sourceKind="manual"
          expiresAt="2026-12-16T04:00:00.000Z"
          signers={SAMPLE_SIGNERS}
          canWriteSign
          canRemindViaZalo
          canCopyZaloReminder
          canCopyLink
          canExtendExpiry
          hasDownloadablePdf
          hasSealedPdf={false}
          onRemindZalo={vi.fn()}
          onCopyLink={vi.fn()}
          onExtendExpiry={vi.fn()}
          onDownloadPdf={vi.fn()}
          onDownloadDossier={vi.fn()}
          nowMs={NOW_MS}
          {...override}
        />
      </IntlProvider>,
    );

  it('renders nothing for draft envelopes', () => {
    expect(renderHero({ status: 'draft' })).toBe('');
  });

  it('renders 1-glance timeline, deadline badge, 1-tap actions, Vy nudge, and empty live region for active sent envelopes', () => {
    const html = renderHero();
    expect(html).toContain('data-testid="sign-sent-progress-hero"');
    expect(html).toContain('data-testid="sign-sent-progress-strip"');
    expect(html).toContain('data-testid="sign-sent-signer-step-signer-1"');
    expect(html).toContain('data-testid="sign-sent-signer-step-signer-2"');
    expect(html).toContain('data-testid="sign-sent-deadline-badge"');
    expect(html).toContain('data-testid="sign-sent-action-remind-zalo"');
    expect(html).toContain('data-testid="sign-sent-action-copy-link"');
    expect(html).toContain('data-testid="sign-sent-action-extend-expiry"');
    expect(html).toContain('data-testid="sign-sent-action-download-pdf"');
    expect(html).toContain('data-testid="sign-sent-action-download-dossier"');
    expect(html).toContain('data-testid="sign-sent-vy-nudge"');
    expect(html).toContain('data-testid="sign-sent-vy-copy-btn"');
    expect(html).toContain('role="status"');
    expect(html).not.toContain(' title="');
  });

  it('renders read-only progress and downloads only for viewer role', () => {
    const html = renderHero({ canWriteSign: false });
    expect(html).toContain('data-testid="sign-sent-progress-hero"');
    expect(html).toContain('data-testid="sign-sent-action-download-pdf"');
    expect(html).toContain('data-testid="sign-sent-action-download-dossier"');
    expect(html).not.toContain('data-testid="sign-sent-action-remind-zalo"');
    expect(html).not.toContain('data-testid="sign-sent-action-copy-link"');
    expect(html).not.toContain('data-testid="sign-sent-action-extend-expiry"');
    expect(html).not.toContain('data-testid="sign-sent-vy-copy-btn"');
  });

  it('renders confidential guard badge without external copy button for hr_contract', () => {
    const html = renderHero({ sourceKind: 'hr_contract' });
    expect(html).toContain('data-testid="sign-sent-vy-confidential-badge"');
    expect(html).not.toContain('data-testid="sign-sent-vy-copy-btn"');
  });
});

describe('SignCeremonyReadyView mobile 375px polish SSR (Slice 90, #8934)', () => {
  const readyState: Extract<PublicSignViewState, { state: 'ready' }> = {
    state: 'ready',
    orgName: 'Cong ty TNHH Ludy',
    title: 'Hop dong dich vu thiet ke',
    message: null,
    signerName: 'Tran Thi B',
    signerRole: 'signer',
    roleLabel: 'Ben B',
    pageCount: 2,
    pageDimensions: [
      { pageNumber: 1, widthPt: 595, heightPt: 842 },
      { pageNumber: 2, widthPt: 595, heightPt: 842 },
    ],
    expiresAt: '2026-12-20T10:00:00.000Z',
    fields: [
      {
        id: 'field-sig-1',
        documentId: null,
        fieldType: 'signature',
        pageNumber: 1,
        xNorm: 0.1,
        yNorm: 0.7,
        wNorm: 0.3,
        hNorm: 0.1,
        label: 'Chu ky Ben B',
        required: true,
        fontSizePt: 12,
        options: null,
      },
      {
        id: 'field-text-1',
        documentId: null,
        fieldType: 'text',
        pageNumber: 1,
        xNorm: 0.1,
        yNorm: 0.5,
        wNorm: 0.4,
        hNorm: 0.06,
        label: 'Chuc vu',
        required: true,
        fontSizePt: 12,
        options: null,
      },
    ],
    requireEmailOtp: false,
    otpVerified: true,
    allowDelegation: false,
    commentsEnabled: false,
    comments: [],
    branding: null,
    sharedSummary: null,
  };

  it('preserves mobile ceremony selectors, 44px touch targets, and remaining-required counter', () => {
    const html = renderToStaticMarkup(
      <IntlProvider locale="vi" messages={catalog('vi')}>
        <SignCeremonyReadyView
          viewState={readyState}
          pdfBytes={null}
          loadingPdf={false}
          pdfError={null}
          viewerRenderError={null}
          pageNumber={1}
          onPageChange={vi.fn()}
          scale={1}
          onScaleChange={vi.fn()}
          onRenderStatusChange={vi.fn()}
          onJumpToNext={vi.fn()}
          answers={{}}
          onUpdateAnswer={vi.fn()}
          padFieldId={null}
          onOpenPad={vi.fn()}
          consentChecked={false}
          onConsentChange={vi.fn()}
          canSubmit={false}
          submitting={false}
          submitError={null}
          onSubmit={vi.fn()}
          declineOpen={false}
          onDeclineOpenChange={vi.fn()}
          declineReason=""
          onDeclineReasonChange={vi.fn()}
          declining={false}
          declineError={null}
          onDeclineSubmit={vi.fn()}
        />
      </IntlProvider>,
    );

    expect(html).toContain('data-testid="sign-ceremony-ready"');
    expect(html).toContain('data-testid="ceremony-mobile-dock"');
    expect(html).toContain('data-testid="ceremony-mobile-counter"');
    expect(html).toContain('data-testid="ceremony-mobile-remaining"');
    expect(html).toContain('data-testid="ceremony-mobile-progress"');
    expect(html).toContain('data-testid="ceremony-mobile-next-btn"');
    expect(html).toContain('data-testid="ceremony-consent-checkbox"');
    expect(html).toContain('data-testid="ceremony-submit-btn"');
    expect(html).toContain('pb-[calc(9.5rem+env(safe-area-inset-bottom))] sm:pb-8');
    expect(html).toContain('safe-area-inset-bottom');
    expect(html).toContain('min-h-11');
  });
});
