// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Wave 44C (#12562): Personal CA Sandbox walkthrough & Dual Org/Member CA challenge display.
import type { SignCaSigningRequestRecord } from '@ludy/kernel-contract';
import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import {
  DualCaChallengePanel,
  selectLatestDualCaRequests,
} from '../src/components/sign/dual-ca-challenge-panel.tsx';
import {
  LIVE_CA_READINESS_PROVIDERS,
  PersonalCaWalkthrough,
  derivePersonalCaWalkthroughState,
} from '../src/components/sign/personal-ca-walkthrough.tsx';
import { catalog } from '../src/i18n/runtime.ts';
import type { SignCaConnectionRecord, SignCaSettingsResult } from '../src/lib/sign-api.ts';
import { SignSettingsView } from '../src/routes/sign-settings.tsx';

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  return {
    orpc: {
      ai: {
        meter: {
          queryOptions: () => ({
            queryKey: ['ai', 'meter'],
            queryFn: () => Promise.reject(new Error('not fetched in static render')),
          }),
        },
      },
      org: {
        get: {
          queryOptions: () => ({
            queryKey: ['org', 'get'],
            queryFn: () => Promise.reject(new Error('not fetched in static render')),
          }),
        },
      },
    },
    queryClient: new QC(),
    client: {},
    errorMessage: (e: unknown) => String(e),
  };
});

function makeConnection(overrides: Partial<SignCaConnectionRecord> = {}): SignCaConnectionRecord {
  return {
    id: '01900000-0000-7000-8000-000000000001',
    provider: 'sandbox',
    label: 'Sandbox PAdES',
    certRef: 'sandbox-default',
    status: 'active',
    lastTestState: null,
    lastTestedAt: null,
    createdBy: '01900000-0000-7000-8000-000000000002',
    createdAt: '2026-12-24T02:00:00.000Z',
    updatedAt: '2026-12-24T02:00:00.000Z',
    ...overrides,
  };
}

function makeCaRequest(overrides: Partial<SignCaSigningRequestRecord> = {}): SignCaSigningRequestRecord {
  return {
    id: '01900000-0000-7000-8000-000000000100',
    envelopeId: '01900000-0000-7000-8000-000000000200',
    signerId: null,
    caConnectionId: null,
    memberCaConnectionId: null,
    caScope: 'org',
    provider: 'vnpt_smartca',
    digestSha256: 'a'.repeat(64),
    certRef: 'cert-ref-1',
    externalTxId: 'tx-1',
    status: 'pending',
    retrySafety: 'reconcile_only',
    challengeCode: null,
    errorCode: null,
    subFilter: null,
    padesFileId: null,
    padesSha256: null,
    pollAttempts: 0,
    nextPollAt: null,
    signedAt: null,
    createdBy: '01900000-0000-7000-8000-000000000002',
    createdAt: '2026-12-24T03:00:00.000Z',
    updatedAt: '2026-12-24T03:00:00.000Z',
    ...overrides,
  };
}

function renderWithIntl(locale: 'vi' | 'en', node: ReactElement): string {
  return renderToStaticMarkup(
    <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
      {node}
    </IntlProvider>,
  );
}

describe('Wave 44C (#12562): Personal CA Sandbox walkthrough', () => {
  it('derives walkthrough step progression accurately from sandbox connection state', () => {
    expect(derivePersonalCaWalkthroughState(null)).toEqual({
      step1Done: false,
      step2Done: false,
      currentStep: 1,
    });

    expect(derivePersonalCaWalkthroughState(makeConnection({ status: 'disabled' }))).toEqual({
      step1Done: false,
      step2Done: false,
      currentStep: 1,
    });

    expect(derivePersonalCaWalkthroughState(makeConnection({ status: 'active', lastTestState: null }))).toEqual({
      step1Done: true,
      step2Done: false,
      currentStep: 2,
    });

    expect(
      derivePersonalCaWalkthroughState(makeConnection({ status: 'active', lastTestState: 'unreachable' })),
    ).toEqual({
      step1Done: true,
      step2Done: false,
      currentStep: 2,
    });

    expect(derivePersonalCaWalkthroughState(makeConnection({ status: 'active', lastTestState: 'works' }))).toEqual({
      step1Done: true,
      step2Done: true,
      currentStep: 3,
    });
  });

  it('renders 3-step Sandbox walkthrough, Ludy eSign vs Public CA copy, and #62 gated readiness badges in Vietnamese and English', () => {
    const htmlVi = renderWithIntl(
      'vi',
      <PersonalCaWalkthrough
        sandboxConnection={null}
        liveCaEnabled={false}
        canEdit={true}
        envelopesHref="/acme/sign/envelopes"
        onEnableSandbox={() => undefined}
        onTestSandbox={() => undefined}
      />,
    );

    expect(htmlVi).toContain('data-testid="personal-ca-walkthrough-card"');
    expect(htmlVi).toContain('data-testid="personal-ca-comparison-box"');
    expect(htmlVi).toContain('Ludy eSign (Miễn phí, 0đ)');
    expect(htmlVi).toContain('Chữ ký số công cộng từ xa (Remote Signing PAdES)');
    expect(htmlVi).toContain('data-testid="personal-ca-walkthrough-step1-btn"');
    expect(htmlVi).toContain('min-h-11');
    expect(htmlVi).not.toContain('data-testid="personal-ca-walkthrough-step2-btn"');
    expect(htmlVi).toContain('href="/acme/sign/envelopes"');
    expect(htmlVi).toContain('Chờ duyệt (#62)');
    for (const provider of LIVE_CA_READINESS_PROVIDERS) {
      expect(htmlVi).toContain(`data-testid="personal-ca-readiness-${provider}"`);
    }
    expect(htmlVi).toContain('MISA eSign');
    expect(htmlVi).toContain('VNPT SmartCA');
    expect(htmlVi).toContain('Viettel MySign');

    const htmlEn = renderWithIntl(
      'en',
      <PersonalCaWalkthrough
        sandboxConnection={makeConnection({ status: 'active', lastTestState: null })}
        liveCaEnabled={true}
        canEdit={true}
        envelopesHref="/acme/sign/envelopes"
        onEnableSandbox={() => undefined}
        onTestSandbox={() => undefined}
      />,
    );

    expect(htmlEn).toContain('Ludy eSign (Free, 0 VND)');
    expect(htmlEn).not.toContain('data-testid="personal-ca-walkthrough-step1-btn"');
    expect(htmlEn).toContain('data-testid="personal-ca-walkthrough-step2-btn"');
    expect(htmlEn).toContain('Ready for live');
  });

  it('hides walkthrough action buttons for read-only viewers and renders inside member scope SignSettingsView only', () => {
    const memberSettings: SignCaSettingsResult = {
      liveCaEnabled: false,
      brokerAvailable: false,
      connections: [],
    };

    const viewerHtml = renderWithIntl(
      'vi',
      <SignSettingsView
        scope="member"
        role="viewer"
        settings={memberSettings}
        envelopesHref="/acme/sign/envelopes"
        onSaveSandbox={() => undefined}
      />,
    );
    expect(viewerHtml).toContain('data-testid="personal-ca-walkthrough-card"');
    expect(viewerHtml).not.toContain('data-testid="personal-ca-walkthrough-step1-btn"');

    const orgHtml = renderWithIntl(
      'vi',
      <SignSettingsView scope="org" role="owner" settings={memberSettings} />,
    );
    expect(orgHtml).not.toContain('data-testid="personal-ca-walkthrough-card"');
  });
});

describe('Wave 44C (#12562): Dual Org + Member CA challenge display', () => {
  it('displays both Org CA and Personal CA status and challenge codes simultaneously even when Personal CA request is newer', () => {
    const newerMemberReq = makeCaRequest({
      id: '01900000-0000-7000-8000-000000000102',
      caScope: 'member',
      caConnectionId: null,
      memberCaConnectionId: '01900000-0000-7000-8000-000000000012',
      provider: 'misa_wesign',
      status: 'pending',
      challengeCode: 'MEM-9988',
      createdAt: '2026-12-24T04:05:00.000Z',
    });
    const olderOrgReq = makeCaRequest({
      id: '01900000-0000-7000-8000-000000000101',
      caScope: 'org',
      caConnectionId: '01900000-0000-7000-8000-000000000011',
      memberCaConnectionId: null,
      provider: 'vnpt_smartca',
      status: 'pending',
      challengeCode: 'ORG-1122',
      createdAt: '2026-12-24T04:00:00.000Z',
    });

    const selection = selectLatestDualCaRequests([newerMemberReq, olderOrgReq]);
    expect(selection.latestOrgCaRequest?.id).toBe(olderOrgReq.id);
    expect(selection.latestMemberCaRequest?.id).toBe(newerMemberReq.id);

    const html = renderWithIntl(
      'vi',
      <DualCaChallengePanel
        latestOrgCaRequest={selection.latestOrgCaRequest}
        latestMemberCaRequest={selection.latestMemberCaRequest}
        activeCaConnection={null}
        activeMemberCaConnection={null}
      />,
    );

    expect(html).toContain('data-testid="sign-org-ca-request-status-row"');
    expect(html).toContain('data-testid="sign-org-ca-request-status"');
    expect(html).toContain('data-testid="sign-org-ca-challenge-code"');
    expect(html).toContain('ORG-1122');

    expect(html).toContain('data-testid="sign-member-ca-request-status-row"');
    expect(html).toContain('data-testid="sign-member-ca-request-status"');
    expect(html).toContain('data-testid="sign-member-ca-challenge-code"');
    expect(html).toContain('MEM-9988');
  });

  it('keeps Org CA signed status visible alongside a pending Personal CA challenge code', () => {
    const orgSigned = makeCaRequest({
      id: '01900000-0000-7000-8000-000000000103',
      caScope: 'org',
      caConnectionId: '01900000-0000-7000-8000-000000000011',
      provider: 'sandbox',
      status: 'signed',
      padesFileId: '01900000-0000-7000-8000-000000000999',
      challengeCode: null,
    });
    const memberPending = makeCaRequest({
      id: '01900000-0000-7000-8000-000000000104',
      caScope: 'member',
      memberCaConnectionId: '01900000-0000-7000-8000-000000000012',
      provider: 'viettel_mysign',
      status: 'pending',
      challengeCode: 'VT-4455',
    });

    const html = renderWithIntl(
      'en',
      <DualCaChallengePanel
        latestOrgCaRequest={orgSigned}
        latestMemberCaRequest={memberPending}
        activeCaConnection={null}
        activeMemberCaConnection={null}
      />,
    );

    expect(html).toContain('PAdES signature embedded');
    expect(html).not.toContain('data-testid="sign-org-ca-challenge-code"');
    expect(html).toContain('Awaiting PAdES signature');
    expect(html).toContain('data-testid="sign-member-ca-challenge-code"');
    expect(html).toContain('VT-4455');
  });

  it('retains a member CA request when memberCaConnectionId is redacted to null for another viewer', () => {
    const redactedMemberReq = makeCaRequest({
      id: '01900000-0000-7000-8000-000000000105',
      caScope: 'member',
      caConnectionId: null,
      memberCaConnectionId: null,
      provider: 'misa_wesign',
      status: 'signed',
      padesFileId: '01900000-0000-7000-8000-000000000998',
    });

    const selection = selectLatestDualCaRequests([redactedMemberReq]);
    expect(selection.latestOrgCaRequest).toBeNull();
    expect(selection.latestMemberCaRequest?.id).toBe(redactedMemberReq.id);
  });

  it('prioritizes the viewer own active member CA request over a newer redacted request from another member', () => {
    const otherMemberNewerReq = makeCaRequest({
      id: '01900000-0000-7000-8000-000000000107',
      caScope: 'member',
      caConnectionId: null,
      memberCaConnectionId: null,
      provider: 'misa_wesign',
      status: 'pending',
      challengeCode: null,
      createdAt: '2026-12-24T04:10:00.000Z',
    });
    const viewerPendingReq = makeCaRequest({
      id: '01900000-0000-7000-8000-000000000106',
      caScope: 'member',
      caConnectionId: null,
      memberCaConnectionId: '01900000-0000-7000-8000-000000000012',
      provider: 'vnpt_smartca',
      status: 'pending',
      challengeCode: 'MY-7788',
      createdAt: '2026-12-24T04:05:00.000Z',
    });

    const selection = selectLatestDualCaRequests([otherMemberNewerReq, viewerPendingReq], {
      activeMemberCaConnectionId: '01900000-0000-7000-8000-000000000012',
    });
    expect(selection.latestMemberCaRequest?.id).toBe(viewerPendingReq.id);
    expect(selection.latestMemberCaRequest?.challengeCode).toBe('MY-7788');
  });

  it('shows active provider hint when no CA requests have been initiated yet', () => {
    const html = renderWithIntl(
      'vi',
      <DualCaChallengePanel
        latestOrgCaRequest={null}
        latestMemberCaRequest={null}
        activeCaConnection={makeConnection({ provider: 'sandbox' })}
        activeMemberCaConnection={null}
      />,
    );

    expect(html).toContain('Sandbox PAdES');
    expect(html).not.toContain('data-testid="sign-org-ca-request-status-row"');
    expect(html).not.toContain('data-testid="sign-member-ca-request-status-row"');
  });
});
