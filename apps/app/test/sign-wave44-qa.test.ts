// SPDX-License-Identifier: AGPL-3.0-only
// Consolidated cross-feature regression, XSS/CSV-formula safety, decimal.js money,
// bilingual VI/EN i18n parity, 375px mobile >=44px touch-target/a11y, and 100% AI-off QA suite
// for eSign Wave 44 (Wave 45E, Slice 148, #12613).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement as h, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { SignCaSigningRequestRecord } from '@ludy/kernel-contract';
import type { BulkTeamMemberCandidate } from '../src/features/sign/bulk-team-roster.ts';
import type { AddendumSignerSummary } from '../src/components/sign/addendum-composer.tsx';
import {
  buildPolicyComplianceCsv,
  buildPolicyCompliancePrintHtml,
  buildPolicyZaloReminder,
  classifyPolicyAckStatus,
  filterPolicyAckRows,
  groupPolicyAckBatches,
  isPolicyKeywordTitle,
  normalizePolicyTitle,
  policyComplianceCsvFilename,
  policyCompliancePrintFilename,
} from '../src/features/sign/policy-ack-tracker.ts';
import { catalog } from '../src/i18n/runtime.ts';
import type {
  SignCaConnectionRecord,
  SignEnvelopeSummary,
  SignTemplateSummary,
} from '../src/lib/sign-api.ts';

vi.mock('@tanstack/react-router', async () => {
  const { createElement } = await import('react');
  return {
    Link: ({
      children,
      className,
      to,
      ...rest
    }: { children?: ReactNode; className?: string; to?: string } & Record<string, unknown>) =>
      createElement(
        'a',
        {
          href: typeof to === 'string' ? to : '#',
          ...(className ? { className } : {}),
          ...(typeof rest['data-testid'] === 'string' ? { 'data-testid': rest['data-testid'] } : {}),
        },
        children,
      ),
  };
});

vi.mock('@ludy/ui/components/dialog', async () => {
  const { createElement } = await import('react');
  const pass =
    (tag: string) =>
    ({
      children,
      closeLabel: _closeLabel,
      showCloseButton: _showCloseButton,
      finalFocus: _finalFocus,
      ...rest
    }: Record<string, unknown> & { children?: ReactNode }) =>
      createElement(tag, rest, children);
  return {
    Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
      open ? createElement('div', { role: 'dialog', 'aria-modal': 'true' }, children) : null,
    DialogClose: pass('button'),
    DialogContent: pass('div'),
    DialogHeader: pass('div'),
    DialogFooter: pass('div'),
    DialogTitle: pass('h2'),
    DialogDescription: pass('p'),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const proxyNode = (segments: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_target, prop: string) => {
        if (prop === 'queryOptions') {
          return (options?: { input?: unknown }) => ({
            queryKey: options?.input === undefined ? segments : [...segments, options.input],
            queryFn: () => Promise.reject(new Error('not fetched in SSR QA test')),
          });
        }
        if (prop === 'mutationOptions') {
          return () => ({ mutationFn: () => Promise.resolve({}) });
        }
        if (prop === 'key') return () => segments;
        return proxyNode([...segments, prop]);
      },
    });
  return {
    orpc: proxyNode([]),
    queryClient: new QC({ defaultOptions: { queries: { retry: false } } }),
    client: {},
    clientForOrg: () => ({}),
    orglessClient: {},
    getCurrentOrg: () => 'acme',
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    isStepUpRequired: () => false,
    apiFetch: vi.fn(),
    fetchFile: vi.fn(),
    uploadFiles: vi.fn(),
  };
});

vi.mock('../src/lib/ai-availability.ts', () => ({
  useAiAvailability: () => ({ status: 'off' as const, resetAt: null, reason: 'ai_off' }),
}));

vi.mock('../src/lib/coworker-names.ts', () => ({
  useCoworkerNames: () => ({
    gm: 'Vy',
    finance: 'Ly',
    sales: 'Uy',
    marketing: 'Dy',
    analytics: 'Ty',
  }),
}));

vi.mock('../src/components/ai-action-button.tsx', async () => {
  const { createElement } = await import('react');
  return {
    AiActionButton: ({
      children,
      className,
      disabled,
      'data-testid': testId,
    }: {
      children?: ReactNode;
      className?: string;
      disabled?: boolean;
      'data-testid'?: string;
    }) =>
      createElement(
        'button',
        {
          type: 'button',
          ...(className ? { className } : {}),
          ...(disabled ? { disabled } : {}),
          ...(testId ? { 'data-testid': testId } : {}),
        },
        children,
      ),
  };
});

vi.mock('../src/components/ai-meter.tsx', async () => {
  const { createElement } = await import('react');
  return {
    AiMeter: ({ module }: { module?: string }) =>
      createElement('div', { 'data-testid': 'ai-meter', 'data-module': module ?? '' }),
  };
});

const {
  ONBOARDING_PACKET_MAX_TEMPLATES,
  ONBOARDING_PACKET_MIN_TEMPLATES,
  WAVE43E_ONBOARDING_STARTERS,
  OnboardingPacketDrawer,
  OnboardingPacketProgressStrip,
  buildOnboardingEnvelopeTitle,
  buildOnboardingReminderCopy,
  buildOnboardingTemplateOptions,
  buildOnboardingTemplateRecipients,
  buildVyOnboardingPacketPrompt,
  generateOnboardingPacketCode,
  getDefaultSelectedOnboardingOptionIds,
  groupOnboardingPackets,
  parseOnboardingEnvelopeTitle,
} = await import('../src/components/sign/onboarding-packet-drawer.tsx');

const { PolicyAckTrackerDialog } = await import('../src/components/sign/policy-ack-tracker.tsx');
const {
  LIVE_CA_READINESS_PROVIDERS,
  PersonalCaWalkthrough,
  derivePersonalCaWalkthroughState,
} = await import('../src/components/sign/personal-ca-walkthrough.tsx');
const { DualCaChallengePanel, selectLatestDualCaRequests } = await import(
  '../src/components/sign/dual-ca-challenge-panel.tsx'
);
const {
  ADDENDUM_PRESET_KINDS,
  MAX_ADDENDUM_PDF_CLAUSES,
  MAX_ADDENDUM_USER_CLAUSES,
  AddendumComposer,
  buildAddendumDefaultTitle,
  buildAddendumPdfClauses,
  buildAddendumPresetClauses,
  buildAddendumReferenceClause,
  formatAddendumCompletionDate,
  formatAddendumHashPreview,
  formatAddendumSignerLine,
  resolveAddendumVerificationHash,
} = await import('../src/components/sign/addendum-composer.tsx');

const APP_SRC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src');
const SAMPLE_SHA256 = 'a1b2c3d4e5f67890a1b2c3d4e5f67890a1b2c3d4e5f67890a1b2c3d4e5f67890';
const SAMPLE_SOURCE_SHA256 = '1111222233334444555566667777888899990000aaaabbbbccccddddeeeeffff';

function renderLocale(element: ReactElement, locale: 'vi' | 'en' = 'vi'): string {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    h(
      QueryClientProvider,
      { client: qc },
      h(IntlProvider, {
        locale,
        messages: catalog(locale),
        timeZone: 'Asia/Ho_Chi_Minh',
        children: element,
      }),
    ),
  );
}

function extractButtonOpeningTags(html: string): string[] {
  return html.match(/<button\b[^>]*>/g) ?? [];
}

function assertPairedLabels(html: string, componentName: string): void {
  const labelForIds = new Set(Array.from(html.matchAll(/<label[^>]+for="([^"]+)"/g), (m) => m[1] ?? ''));
  for (const tagMatch of html.matchAll(/<(input|select|textarea)\b[^>]*>/g)) {
    const tag = tagMatch[0];
    if (/type="hidden"/.test(tag)) continue;
    const idMatch = /\bid="([^"]+)"/.exec(tag);
    const ariaLabelMatch = /\baria-label="([^"]+)"/.exec(tag);
    expect(
      Boolean((idMatch && labelForIds.has(idMatch[1] ?? '')) || ariaLabelMatch),
      `${componentName}: unlabelled form control ${tag}`,
    ).toBe(true);
  }
}

function readNestedRecord(root: unknown, dotPath: string): Record<string, unknown> {
  let cursor: unknown = root;
  for (const segment of dotPath.split('.')) {
    if (!cursor || typeof cursor !== 'object' || !Object.hasOwn(cursor, segment)) {
      throw new Error(`Missing i18n subtree path: ${dotPath} (stopped at ${segment})`);
    }
    cursor = (cursor as Record<string, unknown>)[segment];
  }
  if (!cursor || typeof cursor !== 'object') {
    throw new Error(`Expected object at i18n subtree path: ${dotPath}`);
  }
  return cursor as Record<string, unknown>;
}

function flattenLeaves(obj: Record<string, unknown>, prefix = ''): Record<string, string> {
  const out = Object.create(null) as Record<string, string>;
  for (const [key, val] of Object.entries(obj)) {
    const nextKey = prefix ? `${prefix}.${key}` : key;
    if (val && typeof val === 'object' && !Array.isArray(val)) {
      Object.assign(out, flattenLeaves(val as Record<string, unknown>, nextKey));
    } else if (typeof val === 'string') {
      out[nextKey] = val;
    } else {
      throw new Error(`Unexpected non-string i18n leaf at ${nextKey}`);
    }
  }
  return out;
}

function extractIcuPlaceholders(message: string): string[] {
  const matches = [...message.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1] ?? '');
  return [...new Set(matches)].sort();
}

function makeEnvelope(
  overrides: Partial<SignEnvelopeSummary> & { id: string; title: string },
): SignEnvelopeSummary {
  return {
    status: 'sent',
    routingMode: 'sequential',
    sourceKind: 'standalone',
    sourceId: null,
    sourceFileId: 'file-1',
    inspectStatus: 'passed',
    sealStatus: null,
    certificateCode: null,
    pageCount: 2,
    expiresAt: null,
    sentAt: '2026-12-24T01:00:00.000Z',
    completedAt: null,
    voidedAt: null,
    expiredAt: null,
    version: 1,
    createdBy: 'u-owner',
    createdAt: '2026-12-24T01:00:00.000Z',
    updatedAt: '2026-12-24T02:00:00.000Z',
    signerSummary: { total: 1, signed: 0, waitingForMe: false },
    ...overrides,
  };
}

function makeTemplate(
  overrides: Partial<SignTemplateSummary> & { id: string; title: string },
): SignTemplateSummary {
  return {
    description: null,
    routingMode: 'sequential',
    subject: null,
    message: null,
    expiresInHours: 168,
    status: 'active',
    inspectStatus: 'passed',
    inspectError: null,
    pageCount: 2,
    roleCount: 2,
    nonCcRoleCount: 2,
    fieldCount: 6,
    directLink: null,
    version: 1,
    archivedAt: null,
    createdAt: '2026-12-24T00:00:00.000Z',
    updatedAt: '2026-12-24T00:00:00.000Z',
    ...overrides,
  };
}

function makeCaConnection(overrides: Partial<SignCaConnectionRecord> = {}): SignCaConnectionRecord {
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

function makeCaRequest(
  overrides: Partial<SignCaSigningRequestRecord> = {},
): SignCaSigningRequestRecord {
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

describe('Wave 45E QA (1): Employee Onboarding Signing Packet (44A) pure pipeline & cross-feature routing (#12613)', () => {
  it('generates valid packet codes, round-trips multi-doc envelope titles, and groups packet completion accurately', () => {
    const code = generateOnboardingPacketCode(new Date('2026-12-25T02:00:00.000Z'));
    expect(code).toMatch(/^ONB-261225-[A-Z2-9]{4}$/);

    const title1 = buildOnboardingEnvelopeTitle(code, 'Nguyễn Minh Khôi', 'Internal Employee NDA', 1, 3);
    const parsed1 = parseOnboardingEnvelopeTitle(title1);
    expect(parsed1).toEqual({
      packetCode: code,
      hireName: 'Nguyễn Minh Khôi',
      docTitle: 'Internal Employee NDA',
      expectedTotalDocs: 3,
    });
    expect(parseOnboardingEnvelopeTitle('Regular commercial contract')).toBeNull();

    const envelopes: readonly SignEnvelopeSummary[] = [
      makeEnvelope({
        id: 'env-1',
        title: buildOnboardingEnvelopeTitle(code, 'Nguyễn Minh Khôi', 'Cam kết bảo mật', 1, 3),
        status: 'completed',
        updatedAt: '2026-12-25T03:00:00.000Z',
        signerSummary: { total: 2, signed: 2, waitingForMe: false },
      }),
      makeEnvelope({
        id: 'env-2',
        title: buildOnboardingEnvelopeTitle(code, 'Nguyễn Minh Khôi', 'Biên bản bàn giao tài sản', 2, 3),
        status: 'declined',
        updatedAt: '2026-12-25T04:00:00.000Z',
        signerSummary: { total: 2, signed: 1, waitingForMe: false },
      }),
      makeEnvelope({
        id: 'env-other',
        title: 'Hợp đồng mua bán thiết bị',
        status: 'sent',
      }),
    ];

    const groups = groupOnboardingPackets(envelopes);
    expect(groups).toHaveLength(1);
    const pkt = groups[0]!;
    expect(pkt.packetCode).toBe(code);
    expect(pkt.totalDocs).toBe(3);
    expect(pkt.completedDocs).toBe(1);
    expect(pkt.blockedDocs).toBe(1);
    expect(pkt.pendingDocs).toBe(1);
    expect(pkt.completionPct).toBe(33);

    const reminderVi = buildOnboardingReminderCopy(pkt, 'vi');
    const reminderEn = buildOnboardingReminderCopy(pkt, 'en');
    expect(reminderVi).toContain(code);
    expect(reminderVi).toContain('Biên bản bàn giao tài sản');
    expect(reminderEn).toContain(code);
    expect(reminderEn).toContain('1/3');

    const promptVi = buildVyOnboardingPacketPrompt(pkt, 'vi');
    const promptEn = buildVyOnboardingPacketPrompt(pkt, 'en');
    expect(promptVi.length).toBeLessThanOrEqual(480);
    expect(promptEn.length).toBeLessThanOrEqual(480);
  });

  it('matches installed Wave 43E starters, excludes archived templates, and routes employee vs company rep roles safely', () => {
    expect(WAVE43E_ONBOARDING_STARTERS).toHaveLength(5);

    const options = buildOnboardingTemplateOptions(
      [
        makeTemplate({ id: 'tpl-nda', title: 'Cam kết bảo mật thông tin nhân sự 2026' }),
        makeTemplate({ id: 'tpl-archived', title: 'Employee Asset Handover Minute', status: 'archived' }),
        makeTemplate({ id: 'tpl-custom', title: 'Thỏa thuận thử việc bổ sung' }),
      ],
      'vi',
    );

    const ndaOpt = options.find((o) => o.starterKind === 'internal_employee_nda');
    const assetOpt = options.find((o) => o.starterKind === 'employee_asset_handover');
    expect(ndaOpt?.source).toBe('template');
    expect(ndaOpt?.templateId).toBe('tpl-nda');
    expect(assetOpt?.source).toBe('starter');
    expect(assetOpt?.templateId).toBeNull();
    expect(options.some((o) => o.templateId === 'tpl-archived')).toBe(false);
    expect(options.some((o) => o.templateId === 'tpl-custom')).toBe(true);

    const defaults = getDefaultSelectedOnboardingOptionIds(options);
    expect(defaults.length).toBeGreaterThanOrEqual(ONBOARDING_PACKET_MIN_TEMPLATES);
    expect(defaults.length).toBeLessThanOrEqual(ONBOARDING_PACKET_MAX_TEMPLATES);

    const recipients = buildOnboardingTemplateRecipients(
      [
        {
          roleKey: 'r1',
          signerRole: 'signer',
          roleLabel: 'Đại diện công ty',
          routingOrder: 1,
          deliveryMode: 'email',
          requireEmailOtp: false,
        },
        {
          roleKey: 'r2',
          signerRole: 'signer',
          roleLabel: 'Nhân viên mới',
          routingOrder: 2,
          deliveryMode: 'email',
          requireEmailOtp: true,
        },
        {
          roleKey: 'r3',
          signerRole: 'cc',
          roleLabel: 'Phòng Nhân sự',
          routingOrder: 3,
          deliveryMode: 'email',
          requireEmailOtp: false,
        },
      ],
      { name: 'Nguyễn Minh Khôi', email: 'not-an-email', phone: '0909123456' },
      { name: 'Lê Thu Hà', email: 'ha.le@example.com', phone: null },
      'email',
    );

    expect(recipients).toHaveLength(2);
    expect(recipients[0]).toMatchObject({
      roleKey: 'r1',
      name: 'Lê Thu Hà',
      email: 'ha.le@example.com',
      deliveryMode: 'email',
    });
    expect(recipients[1]).toMatchObject({
      roleKey: 'r2',
      name: 'Nguyễn Minh Khôi',
      email: null,
      phone: '0909123456',
      deliveryMode: 'link',
      requireEmailOtp: true,
    });
  });
});

describe('Wave 45E QA (2): All-Staff Policy Acknowledgement Tracker (44B) grouping, CSV formula safety, & XSS-safe HR export (#12613)', () => {
  it('groups multi-staff and OPC single-staff policy batches, filters diacritic-insensitively, and neutralizes CSV formulas + HTML XSS', () => {
    expect(normalizePolicyTitle('  Nội   quy   công ty 2026 ')).toBe('noi quy cong ty 2026');
    expect(isPolicyKeywordTitle('Sổ tay nhân viên 2026')).toBe(true);
    expect(isPolicyKeywordTitle('Báo giá dịch vụ tháng 12')).toBe(false);

    const envelopes: readonly SignEnvelopeSummary[] = [
      makeEnvelope({
        id: 'env-p1',
        title: 'Nội quy công ty <script>alert(1)</script> 2026',
        status: 'completed',
        completedAt: '2026-12-24T04:00:00.000Z',
        certificateCode: 'POL-2026-001',
        recipients: [
          {
            displayName: 'Trần Thị Bình',
            initials: 'TB',
            status: 'signed',
            signerRole: 'signer',
            viewedAt: '2026-12-24T03:50:00.000Z',
            signedAt: '2026-12-24T04:00:00.000Z',
          },
        ],
      }),
      makeEnvelope({
        id: 'env-p2',
        title: 'Nội quy công ty <script>alert(1)</script> 2026',
        status: 'sent',
        recipients: [
          {
            displayName: '=SUM(A1:A2)',
            initials: 'SU',
            status: 'pending',
            signerRole: 'signer',
            viewedAt: null,
            signedAt: null,
          },
        ],
      }),
      makeEnvelope({
        id: 'env-p3',
        title: 'Nội quy công ty <script>alert(1)</script> 2026',
        status: 'expired',
        recipients: [
          {
            displayName: 'Lê Hoàng Cường',
            initials: 'LC',
            status: 'expired',
            signerRole: 'signer',
            viewedAt: null,
            signedAt: null,
          },
        ],
      }),
      makeEnvelope({
        id: 'env-opc',
        title: 'Company Handbook 2026',
        status: 'sent',
        sentAt: '2026-12-20T01:00:00.000Z',
        recipients: [
          {
            displayName: 'Phạm Gia Huy',
            initials: 'PH',
            status: 'pending',
            signerRole: 'signer',
            viewedAt: null,
            signedAt: null,
          },
        ],
      }),
      makeEnvelope({ id: 'env-draft', title: 'Nội quy công ty 2026', status: 'draft' }),
      makeEnvelope({ id: 'env-hr', title: 'Nội quy công ty 2026', status: 'sent', sourceKind: 'hr_contract' }),
    ];

    expect(classifyPolicyAckStatus(envelopes[0]!)).toBe('signed');
    expect(classifyPolicyAckStatus(envelopes[1]!)).toBe('pending');
    expect(classifyPolicyAckStatus(envelopes[2]!)).toBe('declined');

    const batches = groupPolicyAckBatches(envelopes, 'vi');
    expect(batches).toHaveLength(2);
    const primary = batches[0]!;
    expect(primary.total).toBe(3);
    expect(primary.signedCount).toBe(1);
    expect(primary.pendingCount).toBe(1);
    expect(primary.declinedCount).toBe(1);
    expect(primary.completionPct).toBe(33);
    expect(primary.rows.map((r) => r.status)).toEqual(['pending', 'declined', 'signed']);

    expect(filterPolicyAckRows(primary.rows, 'signed', 'tran thi binh').map((r) => r.envelopeId)).toEqual([
      'env-p1',
    ]);
    expect(filterPolicyAckRows(primary.rows, 'all', 'POL-2026-001').map((r) => r.envelopeId)).toEqual([
      'env-p1',
    ]);

    const reminder = buildPolicyZaloReminder(primary, 'vi');
    expect(reminder.pendingCount).toBe(1);
    expect(reminder.text).toContain('=SUM(A1:A2)');

    const csv = buildPolicyComplianceCsv(primary, primary.rows, 'vi');
    expect(csv.startsWith('\uFEFF')).toBe(true);
    expect(csv).toContain("'=SUM(A1:A2)");
    expect(policyComplianceCsvFilename(primary.title, '2026-12-25')).toMatch(
      /^ludy-policy-ack-[a-z0-9-]+-2026-12-25\.csv$/,
    );
    expect(policyCompliancePrintFilename(primary.title, '2026-12-25')).toMatch(
      /^ludy-policy-ack-[a-z0-9-]+-2026-12-25\.html$/,
    );

    const printHtml = buildPolicyCompliancePrintHtml({
      batch: primary,
      rows: primary.rows,
      filterLabel: 'Tất cả',
      orgName: '<img src=x onerror=alert(1)>',
      generatedAtLabel: '25/12/2026 09:00',
      locale: 'vi',
      vyNote: '<script>evil()</script>',
    });
    expect(printHtml).not.toContain('<script>alert(1)</script>');
    expect(printHtml).not.toContain('<script>evil()</script>');
    expect(printHtml).not.toContain('<img src=x onerror=alert(1)>');
    expect(printHtml).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(printHtml).toContain('&lt;script&gt;evil()&lt;/script&gt;');
  });

  it('keeps desktop table and mobile card individual reminder button labels consistent when canCopyIndividualLink returns false', () => {
    const pendingEnv = makeEnvelope({
      id: 'env-nolink',
      title: 'Nội quy công ty 2026',
      status: 'sent',
      recipients: [
        {
          displayName: 'Nguyễn Văn An',
          initials: 'NA',
          status: 'pending',
          signerRole: 'signer',
          viewedAt: null,
          signedAt: null,
        },
      ],
    });

    const html = renderLocale(
      h(PolicyAckTrackerDialog, {
        open: true,
        onOpenChange: vi.fn(),
        envelopes: [pendingEnv],
        slug: 'acme',
        canManage: true,
        canCopyIndividualLink: () => false,
        onCopyIndividualLink: vi.fn(),
      }),
      'vi',
    );
    const viTracker = readNestedRecord(catalog('vi'), 'sign.policyTracker');
    const copyLinkLabel = String(viTracker.copyLinkButton);
    const copySingleLabel = String(viTracker.copySingleButton);
    expect(html).not.toContain(copyLinkLabel);
    expect(html).toContain(copySingleLabel);
  });
});

describe('Wave 45E QA (3): Personal CA Sandbox Walkthrough & Dual Org/Member CA Challenge Display (44C) (#12613)', () => {
  it('derives walkthrough steps accurately and selects independent Org vs Member CA requests without redaction collisions', () => {
    expect(derivePersonalCaWalkthroughState(null)).toEqual({
      step1Done: false,
      step2Done: false,
      currentStep: 1,
    });
    expect(derivePersonalCaWalkthroughState(makeCaConnection({ status: 'disabled' }))).toEqual({
      step1Done: false,
      step2Done: false,
      currentStep: 1,
    });
    expect(derivePersonalCaWalkthroughState(makeCaConnection({ status: 'active', lastTestState: null }))).toEqual({
      step1Done: true,
      step2Done: false,
      currentStep: 2,
    });
    expect(
      derivePersonalCaWalkthroughState(makeCaConnection({ status: 'active', lastTestState: 'works' })),
    ).toEqual({
      step1Done: true,
      step2Done: true,
      currentStep: 3,
    });

    const otherMemberReq = makeCaRequest({
      id: 'req-other-member',
      caScope: 'member',
      memberCaConnectionId: null,
      challengeCode: 'OTHER-9999',
    });
    const ownMemberReq = makeCaRequest({
      id: 'req-own-member',
      caScope: 'member',
      memberCaConnectionId: 'conn-me',
      challengeCode: 'ME-1234',
    });
    const orgReq = makeCaRequest({
      id: 'req-org',
      caScope: 'org',
      caConnectionId: 'conn-org',
      challengeCode: 'ORG-5678',
    });

    const dual = selectLatestDualCaRequests([otherMemberReq, ownMemberReq, orgReq], {
      activeMemberCaConnectionId: 'conn-me',
    });
    expect(dual.latestOrgCaRequest?.id).toBe('req-org');
    expect(dual.latestMemberCaRequest?.id).toBe('req-own-member');

    const redactedFallback = selectLatestDualCaRequests([otherMemberReq, orgReq]);
    expect(redactedFallback.latestMemberCaRequest?.id).toBe('req-other-member');
    expect(redactedFallback.latestOrgCaRequest?.id).toBe('req-org');
  });

  it('blocks unsafe envelopesHref protocols in PersonalCaWalkthrough and displays simultaneous Org + Member CA challenges', () => {
    for (const unsafeHref of ['//evil.example/phish', 'javascript:alert(1)', 'https://evil.example']) {
      const html = renderLocale(
        h(PersonalCaWalkthrough, {
          sandboxConnection: makeCaConnection({ lastTestState: 'works' }),
          liveCaEnabled: false,
          canEdit: true,
          envelopesHref: unsafeHref,
        }),
        'vi',
      );
      expect(html).not.toContain('personal-ca-walkthrough-step3-link');
      expect(html).not.toContain(unsafeHref);
    }

    const readyHtml = renderLocale(
      h(PersonalCaWalkthrough, {
        sandboxConnection: makeCaConnection({ lastTestState: 'works' }),
        liveCaEnabled: true,
        canEdit: true,
        envelopesHref: '/acme/sign/envelopes',
      }),
      'en',
    );
    expect(readyHtml).toContain('personal-ca-walkthrough-step3-link');
    for (const provider of LIVE_CA_READINESS_PROVIDERS) {
      expect(readyHtml).toContain(`personal-ca-readiness-${provider}`);
    }

    const dualHtml = renderLocale(
      h(DualCaChallengePanel, {
        latestOrgCaRequest: makeCaRequest({
          caScope: 'org',
          caConnectionId: 'conn-org',
          status: 'pending',
          challengeCode: 'ORG-CHALLENGE-2026-UNBROKEN-CODE',
        }),
        latestMemberCaRequest: makeCaRequest({
          caScope: 'member',
          memberCaConnectionId: 'conn-member',
          provider: 'viettel_mysign',
          status: 'signed',
          padesFileId: null,
          challengeCode: null,
        }),
        activeCaConnection: null,
        activeMemberCaConnection: null,
      }),
      'vi',
    );
    expect(dualHtml).toContain('sign-org-ca-challenge-code');
    expect(dualHtml).toContain('ORG-CHALLENGE-2026-UNBROKEN-CODE');
    expect(dualHtml).toContain('sign-member-ca-request-status');
  });
});

describe('Wave 45E QA (4): 1-Click Contract Addendum Composer (44D) metadata pre-fill, presets, money & neutralization (#12613)', () => {
  it('resolves hashes, formats UTC+7 dates, builds all 4 presets with decimal money, and caps/neutralizes PDF clauses', () => {
    expect(resolveAddendumVerificationHash(`  ${SAMPLE_SHA256} `, SAMPLE_SOURCE_SHA256)).toBe(SAMPLE_SHA256);
    expect(resolveAddendumVerificationHash('   ', SAMPLE_SOURCE_SHA256)).toBe(SAMPLE_SOURCE_SHA256);
    expect(resolveAddendumVerificationHash(null, null)).toBeNull();

    expect(formatAddendumHashPreview(SAMPLE_SHA256)).toBe('a1b2c3d4e5...e5f67890');
    expect(formatAddendumHashPreview('short-hash')).toBe('short-hash');

    expect(formatAddendumCompletionDate('2026-12-24T18:30:00.000Z', 'vi')).toBe('25/12/2026');
    expect(formatAddendumCompletionDate('2026-12-24T18:30:00.000Z', 'en')).toBe('2026-12-25');
    expect(formatAddendumCompletionDate('invalid-date', 'vi')).toBe('');

    const signers: readonly AddendumSignerSummary[] = [
      { id: 's1', name: 'Nguyễn Văn An', roleLabel: 'KT. Giám đốc - Phó Giám đốc' },
      { id: 's2', name: 'Trần Thị Bình', signerRole: 'signer' },
    ];
    expect(formatAddendumSignerLine(signers, 'vi')).toBe(
      'Nguyễn Văn An (KT. Giám đốc - Phó Giám đốc); Trần Thị Bình (signer)',
    );
    expect(formatAddendumSignerLine([], 'en')).toBe('Original contract signatories');

    expect(buildAddendumDefaultTitle('Hợp đồng dịch vụ 2026', '02', 'vi')).toBe(
      'Phụ lục hợp đồng số 02 - Hợp đồng dịch vụ 2026',
    );
    expect(buildAddendumDefaultTitle('Service Agreement 2026', '02', 'en')).toBe(
      'Contract Addendum No. 02 - Service Agreement 2026',
    );

    const refVi = buildAddendumReferenceClause({
      parentTitle: 'Hợp đồng dịch vụ 2026',
      completedAt: '2026-12-24T09:00:00.000Z',
      certificateCode: 'LD-2026-1234',
      verificationSha256: SAMPLE_SHA256,
      signers,
      addendumNumber: '01',
      effectiveDate: '2026-12-25',
      locale: 'vi',
    });
    expect(refVi.body).toContain('LD-2026-1234');
    expect(refVi.body).toContain(SAMPLE_SHA256);

    for (const locale of ['vi', 'en'] as const) {
      for (const preset of ADDENDUM_PRESET_KINDS) {
        const clauses = buildAddendumPresetClauses({
          preset,
          parentTitle: 'Hợp đồng dịch vụ 2026',
          effectiveDate: '2026-12-25',
          newExpiryDate: '2027-12-25',
          contractValue: '15000000',
          currency: 'VND',
          locale,
        });
        expect(clauses).toHaveLength(2);
        expect(clauses[0]?.body.length).toBeGreaterThan(10);
        if (preset === 'price_adjustment') {
          expect(clauses[0]?.body).toContain('15.000.000');
        }
        if (preset === 'term_extension') {
          expect(clauses[0]?.body).toContain('2027-12-25');
        }
      }
    }

    const manyClauses = Array.from({ length: MAX_ADDENDUM_USER_CLAUSES + 3 }, (_, idx) => ({
      localId: `c-${idx}`,
      heading: `Clause ${idx + 1}`,
      body: `Body ${idx + 1}`,
      proposedByAi: false,
    }));
    const built = buildAddendumPdfClauses({ referenceClause: refVi, userClauses: manyClauses });
    expect(built).toHaveLength(MAX_ADDENDUM_PDF_CLAUSES);
    expect(built[0]?.heading).toBe(refVi.heading);

    expect(
      buildAddendumPdfClauses({
        referenceClause: refVi,
        userClauses: [{ localId: 'empty', heading: 'H', body: '   ', proposedByAi: false }],
      }),
    ).toEqual([]);
  });
});

describe('Wave 45E QA (5): Bilingual VI/EN i18n parity across all Wave 44 namespaces (#12613)', () => {
  it('enforces 100% VI/EN leaf key parity, identical ICU placeholders, and zero em dashes across Wave 44A-44D', () => {
    const viCatalog = catalog('vi');
    const enCatalog = catalog('en');

    const wave44Subtrees = [
      'sign.onboardingPacket',
      'sign.policyTracker',
      'sign.ca.walkthrough',
      'sign.addendumComposer',
    ] as const;

    let totalVerifiedKeys = 0;
    for (const subtreePath of wave44Subtrees) {
      const viLeaves = flattenLeaves(readNestedRecord(viCatalog, subtreePath));
      const enLeaves = flattenLeaves(readNestedRecord(enCatalog, subtreePath));
      const viKeys = Object.keys(viLeaves).sort();
      const enKeys = Object.keys(enLeaves).sort();

      expect(viKeys, `Key parity mismatch in ${subtreePath}`).toEqual(enKeys);
      expect(viKeys.length, `Expected non-empty subtree ${subtreePath}`).toBeGreaterThan(0);

      for (const key of viKeys) {
        const viVal = viLeaves[key]!;
        const enVal = enLeaves[key]!;
        expect(viVal.trim().length, `Empty VI value at ${subtreePath}.${key}`).toBeGreaterThan(0);
        expect(enVal.trim().length, `Empty EN value at ${subtreePath}.${key}`).toBeGreaterThan(0);
        expect(
          extractIcuPlaceholders(viVal),
          `ICU placeholder mismatch at ${subtreePath}.${key}`,
        ).toEqual(extractIcuPlaceholders(enVal));
        expect(viVal, `Em dash found in VI ${subtreePath}.${key}`).not.toContain('\u2014');
        expect(enVal, `Em dash found in EN ${subtreePath}.${key}`).not.toContain('\u2014');
        totalVerifiedKeys += 1;
      }
    }

    const wave44CaKeys: ReadonlyArray<readonly [string, readonly string[]]> = [
      [
        'sign.ca',
        [
          'envelopeSectionTitle',
          'envelopeActiveProvider',
          'orgActiveProvider',
          'personalActiveProvider',
          'challengeCodeLabel',
        ],
      ],
      ['sign.ca.requestStatus', ['pending', 'signed', 'failed', 'rejected', 'expired']],
      ['sign.ca.providers', ['sandbox', 'misa_wesign', 'vnpt_smartca', 'viettel_mysign']],
    ];

    for (const [namespace, keys] of wave44CaKeys) {
      const viRec = readNestedRecord(viCatalog, namespace);
      const enRec = readNestedRecord(enCatalog, namespace);
      for (const key of keys) {
        const viVal = viRec[key];
        const enVal = enRec[key];
        expect(typeof viVal, `Missing VI ${namespace}.${key}`).toBe('string');
        expect(typeof enVal, `Missing EN ${namespace}.${key}`).toBe('string');
        expect((viVal as string).trim().length).toBeGreaterThan(0);
        expect((enVal as string).trim().length).toBeGreaterThan(0);
        expect(extractIcuPlaceholders(viVal as string)).toEqual(extractIcuPlaceholders(enVal as string));
        expect(viVal as string).not.toContain('\u2014');
        expect(enVal as string).not.toContain('\u2014');
        totalVerifiedKeys += 1;
      }
    }

    expect(totalVerifiedKeys).toBeGreaterThanOrEqual(160);
  });
});

describe('Wave 45E QA (6): 375px Mobile >=44px touch-target, wrapping, paired labels & ARIA checks in VI and EN (#12613)', () => {
  it('verifies >=44px (min-h-11) buttons, wrap-safe classes, paired labels, and zero XSS across all Wave 44A-44D components', () => {
    const teamMembers: readonly BulkTeamMemberCandidate[] = [
      {
        userId: 'u-long',
        displayName: 'Nguyễn Minh Khôi <script>alert(1)</script>',
        email: 'very.long.employee.email.address.for.375px.viewport@example.com',
        role: 'member',
      },
    ];

    const onboardingEnvelopes: readonly SignEnvelopeSummary[] = [
      makeEnvelope({
        id: 'env-onb-1',
        title: buildOnboardingEnvelopeTitle(
          'ONB-261225-ABCD',
          'Nguyễn Minh Khôi',
          'SuperLongUnbrokenOnboardingDocumentTitleFor375pxViewportOverflowCheck2026',
          1,
          2,
        ),
        status: 'sent',
      }),
      makeEnvelope({
        id: 'env-onb-2',
        title: buildOnboardingEnvelopeTitle('ONB-261225-ABCD', 'Nguyễn Minh Khôi', 'Company Handbook', 2, 2),
        status: 'completed',
      }),
    ];

    const policyEnvelopes: readonly SignEnvelopeSummary[] = [
      makeEnvelope({
        id: 'env-pol-1',
        title: 'Nội quy lao động 2026',
        status: 'sent',
        recipients: [
          {
            displayName: 'Nguyễn Văn An',
            initials: 'NA',
            status: 'pending',
            signerRole: 'signer',
            viewedAt: null,
            signedAt: null,
          },
        ],
      }),
      makeEnvelope({
        id: 'env-pol-2',
        title: 'Nội quy lao động 2026',
        status: 'completed',
        completedAt: '2026-12-24T05:00:00.000Z',
        certificateCode: 'POL-2026-999',
        recipients: [
          {
            displayName: 'Trần Thị Bình',
            initials: 'TB',
            status: 'signed',
            signerRole: 'signer',
            viewedAt: '2026-12-24T04:45:00.000Z',
            signedAt: '2026-12-24T05:00:00.000Z',
          },
        ],
      }),
    ];

    const addendumSigners: readonly AddendumSignerSummary[] = [
      {
        id: 's-1',
        name: 'Nguyễn Văn An',
        roleLabel: 'KT. Tổng Giám đốc - Phó Tổng Giám đốc Phụ trách Tài chính (GUQ 15/2026)',
        signerRole: 'signer',
      },
    ];

    const surfaces: readonly {
      name: string;
      element: ReactElement;
      minButtons: number;
      checkLabels: boolean;
      requiredMarkers: readonly string[];
    }[] = [
      {
        name: 'OnboardingPacketDrawer',
        element: h(OnboardingPacketDrawer, {
          open: true,
          onOpenChange: vi.fn(),
          slug: 'acme',
          currentUser: { name: 'Lê Thu Hà', email: 'ha.le@example.com' },
          teamMembers,
          initialTemplates: [
            makeTemplate({
              id: 'tpl-long',
              title: 'SuperLongUnbrokenTemplateTitleFor375pxMobileViewportCheck2026',
            }),
          ],
        }),
        minButtons: 6,
        checkLabels: true,
        requiredMarkers: [
          'sign-onboarding-packet-drawer',
          'role="group"',
          'aria-pressed=',
          'min-w-0',
          'truncate',
        ],
      },
      {
        name: 'OnboardingPacketProgressStrip',
        element: h(OnboardingPacketProgressStrip, {
          envelopes: onboardingEnvelopes,
          slug: 'acme',
          canAskVy: true,
          onOpenDrawer: vi.fn(),
        }),
        minButtons: 3,
        checkLabels: false,
        requiredMarkers: [
          'sign-onboarding-packets-strip',
          'role="progressbar"',
          '<span class="truncate">',
          'min-h-11',
        ],
      },
      {
        name: 'PolicyAckTrackerDialog',
        element: h(PolicyAckTrackerDialog, {
          open: true,
          onOpenChange: vi.fn(),
          envelopes: policyEnvelopes,
          slug: 'acme',
          orgName: 'Công ty TNHH Bình An',
          canManage: true,
        }),
        minButtons: 9,
        checkLabels: true,
        requiredMarkers: [
          'sign-policy-ack-tracker-dialog',
          'role="progressbar"',
          'role="group"',
          'aria-pressed=',
          'sign-policy-ack-mobile-list',
          'sign-policy-ack-ai-off-notice',
        ],
      },
      {
        name: 'PersonalCaWalkthrough (step 1)',
        element: h(PersonalCaWalkthrough, {
          sandboxConnection: null,
          liveCaEnabled: false,
          canEdit: true,
          envelopesHref: '/acme/sign/envelopes',
          onEnableSandbox: vi.fn(),
          onTestSandbox: vi.fn(),
        }),
        minButtons: 1,
        checkLabels: false,
        requiredMarkers: [
          'personal-ca-walkthrough-card',
          'personal-ca-walkthrough-step1-btn',
          'personal-ca-walkthrough-step3-link',
          'flex-wrap',
          'max-w-full',
        ],
      },
      {
        name: 'PersonalCaWalkthrough (step 2)',
        element: h(PersonalCaWalkthrough, {
          sandboxConnection: makeCaConnection({ status: 'active', lastTestState: null }),
          liveCaEnabled: true,
          canEdit: true,
          envelopesHref: '/acme/sign/envelopes',
          onEnableSandbox: vi.fn(),
          onTestSandbox: vi.fn(),
        }),
        minButtons: 1,
        checkLabels: false,
        requiredMarkers: ['personal-ca-walkthrough-step2-btn', 'min-h-11'],
      },
      {
        name: 'DualCaChallengePanel',
        element: h(DualCaChallengePanel, {
          latestOrgCaRequest: makeCaRequest({
            caScope: 'org',
            caConnectionId: 'conn-org',
            status: 'pending',
            challengeCode: 'UNBROKEN_ORG_CHALLENGE_CODE_FOR_375PX_VIEWPORT_CHECK_2026',
          }),
          latestMemberCaRequest: makeCaRequest({
            caScope: 'member',
            memberCaConnectionId: 'conn-member',
            provider: 'misa_wesign',
            status: 'pending',
            challengeCode: 'UNBROKEN_MEMBER_CHALLENGE_CODE_FOR_375PX_VIEWPORT_CHECK_2026',
          }),
          activeCaConnection: null,
          activeMemberCaConnection: null,
        }),
        minButtons: 0,
        checkLabels: false,
        requiredMarkers: [
          'sign-dual-ca-challenge-panel',
          'sign-org-ca-challenge-code',
          'sign-member-ca-challenge-code',
          '[overflow-wrap:anywhere]',
        ],
      },
      {
        name: 'AddendumComposer',
        element: h(AddendumComposer, {
          open: true,
          onOpenChange: vi.fn(),
          parentEnvelopeId: 'env-parent-1',
          parentTitle: 'SuperLongUnbrokenParentContractTitleFor375pxMobileViewportCheck2026',
          completedAt: '2026-12-24T09:00:00.000Z',
          certificateCode: 'LD-2026-8899',
          sealedSha256: SAMPLE_SHA256,
          parentSigners: addendumSigners,
          onCreated: vi.fn(),
        }),
        minButtons: 9,
        checkLabels: true,
        requiredMarkers: [
          'sign-addendum-composer-dialog',
          'addendum-parent-reference',
          'addendum-reference-preview',
          '[overflow-wrap:anywhere]',
          'role="group"',
          'aria-pressed=',
        ],
      },
    ];

    for (const locale of ['vi', 'en'] as const) {
      for (const surface of surfaces) {
        const html = renderLocale(surface.element, locale);
        expect(html.length, `${surface.name} (${locale}) should render non-empty markup`).toBeGreaterThan(0);
        expect(html, `${surface.name} (${locale}) leaked unescaped <script>`).not.toContain(
          '<script>alert(1)</script>',
        );

        for (const marker of surface.requiredMarkers) {
          expect(html, `${surface.name} (${locale}) missing marker ${marker}`).toContain(marker);
        }

        if (surface.checkLabels) {
          assertPairedLabels(html, `${surface.name} (${locale})`);
        }

        const buttonTags = extractButtonOpeningTags(html);
        expect(
          buttonTags.length,
          `${surface.name} (${locale}) expected at least ${surface.minButtons} buttons`,
        ).toBeGreaterThanOrEqual(surface.minButtons);

        for (const tag of buttonTags) {
          if (tag.includes('role="checkbox"')) {
            continue;
          }
          const has44pxTarget = /\b(?:min-h-11|h-11|max-md:min-h-11)\b/.test(tag);
          expect(
            has44pxTarget,
            `${surface.name} (${locale}) button lacks 44px mobile touch target (min-h-11/h-11): ${tag}`,
          ).toBe(true);
        }
      }
    }
  });
});

describe('Wave 45E QA (7): 100% AI-off deterministic parity across Wave 44 modules (#12613)', () => {
  it('contains zero LLM, AI availability, or network fetch dependencies across pure Wave 44 helpers and CA components', () => {
    const pureWave44SourceFiles = [
      'features/sign/policy-ack-tracker.ts',
      'components/sign/personal-ca-walkthrough.tsx',
      'components/sign/dual-ca-challenge-panel.tsx',
    ] as const;

    const forbiddenPatterns: readonly RegExp[] = [
      /\buseAiAvailability\b/,
      /\bai\.meter\b/,
      /\bfetch\s*\(/,
      /\bapiFetch\b/,
      /packages\/agent/,
      /openai/i,
    ];

    for (const relPath of pureWave44SourceFiles) {
      const fullPath = path.join(APP_SRC_DIR, relPath);
      const source = fs.readFileSync(fullPath, 'utf8');
      for (const pattern of forbiddenPatterns) {
        expect(pattern.test(source), `Unexpected AI/network dependency (${pattern}) in ${relPath}`).toBe(
          false,
        );
      }
    }
  });

  it('produces identical deterministic outputs across repeated pure Wave 44 helper executions with zero network access', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
      throw new Error('Network call forbidden in AI-off deterministic Wave 44 helpers');
    });

    try {
      const onbEnvs: readonly SignEnvelopeSummary[] = [
        makeEnvelope({
          id: 'det-onb-1',
          title: buildOnboardingEnvelopeTitle('ONB-261225-DET1', 'Nguyễn Văn An', 'NDA', 1, 2),
          status: 'completed',
        }),
      ];
      expect(groupOnboardingPackets(onbEnvs)).toEqual(groupOnboardingPackets(onbEnvs));

      const polEnvs: readonly SignEnvelopeSummary[] = [
        makeEnvelope({
          id: 'det-pol-1',
          title: 'Nội quy công ty 2026',
          status: 'sent',
          recipients: [
            {
              displayName: 'Nguyễn Văn An',
              initials: 'NA',
              status: 'pending',
              signerRole: 'signer',
              viewedAt: null,
              signedAt: null,
            },
          ],
        }),
      ];
      const batches1 = groupPolicyAckBatches(polEnvs, 'vi');
      const batches2 = groupPolicyAckBatches(polEnvs, 'vi');
      expect(batches1).toEqual(batches2);
      expect(buildPolicyComplianceCsv(batches1[0]!, batches1[0]!.rows, 'vi')).toBe(
        buildPolicyComplianceCsv(batches2[0]!, batches2[0]!.rows, 'vi'),
      );

      const caConn = makeCaConnection({ status: 'active', lastTestState: 'works' });
      expect(derivePersonalCaWalkthroughState(caConn)).toEqual(derivePersonalCaWalkthroughState(caConn));

      const caReqs = [
        makeCaRequest({ id: 'r-org', caScope: 'org', caConnectionId: 'c-org' }),
        makeCaRequest({ id: 'r-mem', caScope: 'member', memberCaConnectionId: 'c-mem' }),
      ];
      expect(selectLatestDualCaRequests(caReqs)).toEqual(selectLatestDualCaRequests(caReqs));

      const presetInput = {
        preset: 'price_adjustment' as const,
        parentTitle: 'Hợp đồng dịch vụ 2026',
        effectiveDate: '2026-12-25',
        contractValue: '25000000',
        currency: 'VND' as const,
        locale: 'vi' as const,
      };
      expect(buildAddendumPresetClauses(presetInput)).toEqual(buildAddendumPresetClauses(presetInput));

      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
