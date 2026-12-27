// SPDX-License-Identifier: AGPL-3.0-only
// Unit, SSR accessibility, and i18n parity tests for Wave 44A (Slice 139, #12560):
// Employee Onboarding Signing Packet (Multi-Doc Bundle Sender).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viCatalog } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import type { BulkTeamMemberCandidate } from '../src/features/sign/bulk-team-roster.ts';
import type { SignEnvelopeSummary, SignTemplateSummary } from '../src/lib/sign-api.ts';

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
  const wrap =
    (tag: string) =>
    ({ children, className, ...rest }: { children?: ReactNode; className?: string } & Record<string, unknown>) =>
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
    client: {},
    clientForOrg: undefined,
    getCurrentOrg: () => 'acme',
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    isStepUpRequired: () => false,
    apiFetch: vi.fn(),
    fetchFile: vi.fn(),
    uploadFiles: vi.fn(),
  };
});

vi.mock('../src/lib/ai-availability.ts', () => ({
  useAiAvailability: () => ({ status: 'ok' as const, resetAt: null }),
}));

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

function renderLocale(node: ReactNode, locale: 'vi' | 'en' = 'vi', qc = new QueryClient()): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

function assertPairedLabels(html: string): void {
  const labelForMatches = new Set(Array.from(html.matchAll(/<label[^>]+for="([^"]+)"/g), (m) => m[1]!));
  for (const tagMatch of html.matchAll(/<(input|select|textarea)\b[^>]*>/g)) {
    const tag = tagMatch[0];
    if (/type="hidden"/.test(tag)) continue;
    const idMatch = /\bid="([^"]+)"/.exec(tag);
    const ariaLabelMatch = /\baria-label="([^"]+)"/.exec(tag);
    expect(Boolean((idMatch && labelForMatches.has(idMatch[1]!)) || ariaLabelMatch), `Unlabelled control: ${tag}`).toBe(
      true,
    );
  }
}

function makeEnvelope(overrides: Partial<SignEnvelopeSummary> & { id: string; title: string }): SignEnvelopeSummary {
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
    sentAt: '2026-12-24T01:00:00Z',
    completedAt: null,
    voidedAt: null,
    expiredAt: null,
    version: 1,
    createdBy: 'u-owner',
    createdAt: '2026-12-24T01:00:00Z',
    updatedAt: '2026-12-24T02:00:00Z',
    signerSummary: { total: 2, signed: 0, waitingForMe: false },
    ...overrides,
  };
}

function makeTemplate(overrides: Partial<SignTemplateSummary> & { id: string; title: string }): SignTemplateSummary {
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
    createdAt: '2026-12-24T00:00:00Z',
    updatedAt: '2026-12-24T00:00:00Z',
    ...overrides,
  };
}

const SAMPLE_TEAM: readonly BulkTeamMemberCandidate[] = [
  {
    userId: 'u-1',
    displayName: 'Tran Minh Khoi',
    email: 'khoi.tran@example.com',
    role: 'member',
  },
  {
    userId: 'u-2',
    displayName: 'Le Thu Ha',
    email: 'ha.le@example.com',
    role: 'admin',
  },
];

describe('Wave 44A Onboarding Packet pure helpers (#12560)', () => {
  it('generates packet code and round-trips onboarding envelope titles', () => {
    const code = generateOnboardingPacketCode(new Date('2026-12-24T10:00:00Z'));
    expect(code).toMatch(/^ONB-261224-[A-Z0-9]{4}$/);

    const title = buildOnboardingEnvelopeTitle(code, '  Tran Minh Khoi  ', 'Internal Employee NDA');
    expect(title).toBe(`[${code}] Tran Minh Khoi - Internal Employee NDA`);

    const parsed = parseOnboardingEnvelopeTitle(title);
    expect(parsed).toEqual({
      packetCode: code,
      hireName: 'Tran Minh Khoi',
      docTitle: 'Internal Employee NDA',
    });

    expect(parseOnboardingEnvelopeTitle('Regular Commercial Contract 2026')).toBeNull();
  });

  it('groups onboarding envelopes by packet code and computes signed vs pending counts', () => {
    const envelopes: SignEnvelopeSummary[] = [
      makeEnvelope({
        id: 'env-1',
        title: '[ONB-261224-AB12] Tran Minh Khoi - Internal Employee NDA',
        status: 'completed',
        updatedAt: '2026-12-24T03:00:00Z',
        recipients: [
          {
            displayName: 'Tran Minh Khoi',
            initials: 'TK',
            signerRole: 'signer',
            status: 'signed',
            viewedAt: '2026-12-24T02:00:00Z',
            signedAt: '2026-12-24T03:00:00Z',
          },
        ],
      }),
      makeEnvelope({
        id: 'env-2',
        title: '[ONB-261224-AB12] Tran Minh Khoi - Employee Asset Handover Minute',
        status: 'sent',
        updatedAt: '2026-12-24T04:00:00Z',
      }),
      makeEnvelope({
        id: 'env-3',
        title: '[ONB-261224-AB12] Tran Minh Khoi - Company Handbook Ack',
        status: 'declined',
        updatedAt: '2026-12-24T05:00:00Z',
      }),
      makeEnvelope({
        id: 'env-unrelated',
        title: 'Service Agreement Q4',
        status: 'sent',
      }),
    ];

    const groups = groupOnboardingPackets(envelopes);
    expect(groups).toHaveLength(1);
    const packet = groups[0]!;
    expect(packet.packetCode).toBe('ONB-261224-AB12');
    expect(packet.hireName).toBe('Tran Minh Khoi');
    expect(packet.hireEmail).toBeNull();
    expect(packet.totalDocs).toBe(3);
    expect(packet.completedDocs).toBe(1);
    expect(packet.pendingDocs).toBe(1);
    expect(packet.blockedDocs).toBe(1);
    expect(packet.completionPct).toBe(33);
  });

  it('pre-selects the 3 Wave 43E starter templates by default and reuses installed workspace templates', () => {
    const installedNda = makeTemplate({
      id: 'tpl-nda-installed',
      title: 'Cam kết bảo mật thông tin nhân sự',
    });
    const customLabor = makeTemplate({
      id: 'tpl-labor-custom',
      title: 'Hợp đồng lao động chính thức',
    });

    const options = buildOnboardingTemplateOptions([installedNda, customLabor], 'vi');
    expect(options).toHaveLength(WAVE43E_ONBOARDING_STARTERS.length + 2);

    const ndaOption = options.find((opt) => opt.starterKind === 'internal_employee_nda');
    expect(ndaOption?.source).toBe('template');
    expect(ndaOption?.templateId).toBe('tpl-nda-installed');
    expect(ndaOption?.defaultSelected).toBe(false);

    const handbookOption = options.find((opt) => opt.starterKind === 'company_handbook_ack');
    expect(handbookOption?.source).toBe('starter');
    expect(handbookOption?.templateId).toBeNull();

    const defaults = getDefaultSelectedOnboardingOptionIds(options);
    expect(defaults).toHaveLength(3);
    expect(defaults.length).toBeGreaterThanOrEqual(ONBOARDING_PACKET_MIN_TEMPLATES);
    expect(defaults.length).toBeLessThanOrEqual(ONBOARDING_PACKET_MAX_TEMPLATES);
    expect(defaults).toContain('starter:internal_employee_nda');
    expect(defaults).toContain('starter:employee_asset_handover');
    expect(defaults).toContain('starter:company_handbook_ack');
  });

  it('maps 2-role Wave 43E templates so r1 goes to company rep and r2 goes to new hire', () => {
    const recipients = buildOnboardingTemplateRecipients(
      [
        {
          roleKey: 'r1',
          signerRole: 'signer',
          roleLabel: 'Đại diện Công ty (Người sử dụng lao động)',
          routingOrder: 1,
          deliveryMode: 'email',
          requireEmailOtp: false,
        },
        {
          roleKey: 'r2',
          signerRole: 'signer',
          roleLabel: 'Nhân sự cam kết',
          routingOrder: 2,
          deliveryMode: 'email',
          requireEmailOtp: false,
        },
      ],
      { name: 'Tran Minh Khoi', email: 'khoi.tran@example.com', phone: null },
      { name: 'Le Thu Ha', email: 'ha.le@example.com', phone: null },
      'email',
    );

    expect(recipients).toHaveLength(2);
    expect(recipients[0]).toMatchObject({
      roleKey: 'r1',
      name: 'Le Thu Ha',
      email: 'ha.le@example.com',
      deliveryMode: 'email',
    });
    expect(recipients[1]).toMatchObject({
      roleKey: 'r2',
      name: 'Tran Minh Khoi',
      email: 'khoi.tran@example.com',
      deliveryMode: 'email',
    });

    // Regression check for company_handbook_ack where r1 contains "Nhân sự" in "Đại diện Công ty (Nhân sự / Ban Giám đốc)".
    const handbookRecipients = buildOnboardingTemplateRecipients(
      [
        {
          roleKey: 'r1',
          signerRole: 'signer',
          roleLabel: 'Đại diện Công ty (Nhân sự / Ban Giám đốc)',
          routingOrder: 1,
          deliveryMode: 'email',
          requireEmailOtp: false,
        },
        {
          roleKey: 'r2',
          signerRole: 'signer',
          roleLabel: 'Nhân viên xác nhận',
          routingOrder: 2,
          deliveryMode: 'email',
          requireEmailOtp: false,
        },
      ],
      { name: 'Tran Minh Khoi', email: 'khoi.tran@example.com', phone: null },
      { name: 'Le Thu Ha', email: 'ha.le@example.com', phone: null },
      'email',
    );
    expect(handbookRecipients[0]?.name).toBe('Le Thu Ha');
    expect(handbookRecipients[1]?.name).toBe('Tran Minh Khoi');
  });

  it('builds bilingual 1-click reminder copy and Vy summary prompt without em dashes', () => {
    const [packet] = groupOnboardingPackets([
      makeEnvelope({
        id: 'env-1',
        title: '[ONB-261224-XY99] Tran Minh Khoi - Internal Employee NDA',
        status: 'completed',
      }),
      makeEnvelope({
        id: 'env-2',
        title: '[ONB-261224-XY99] Tran Minh Khoi - Company Handbook Ack',
        status: 'sent',
      }),
    ]);
    expect(packet).toBeDefined();

    const viReminder = buildOnboardingReminderCopy(packet!, 'vi');
    expect(viReminder).toContain('ONB-261224-XY99');
    expect(viReminder).toContain('1/2');
    expect(viReminder).toContain('Company Handbook Ack');
    expect(viReminder).not.toContain('\u2014');

    const enReminder = buildOnboardingReminderCopy(packet!, 'en');
    expect(enReminder).toContain('ONB-261224-XY99');
    expect(enReminder).toContain('1/2 signed');
    expect(enReminder).toContain('Company Handbook Ack');
    expect(enReminder).not.toContain('\u2014');

    const vyPrompt = buildVyOnboardingPacketPrompt(packet!, 'vi');
    expect(vyPrompt).toContain('ONB-261224-XY99');
    expect(vyPrompt).toContain('Company Handbook Ack');
    expect(vyPrompt.length).toBeLessThanOrEqual(500);
  });

  it('sanitizes invalid email and short phone values before template instantiation', () => {
    const recipients = buildOnboardingTemplateRecipients(
      [
        {
          roleKey: 'r1',
          signerRole: 'signer',
          roleLabel: 'Employee',
          routingOrder: 1,
          deliveryMode: 'email',
          requireEmailOtp: false,
        },
      ],
      { name: 'Tran Minh Khoi', email: 'not-an-email', phone: '123' },
      null,
      'email',
    );

    expect(recipients).toHaveLength(1);
    expect(recipients[0]).toMatchObject({
      roleKey: 'r1',
      name: 'Tran Minh Khoi',
      email: null,
      phone: null,
      deliveryMode: 'link',
    });
  });

  it('tracks expectedTotalDocs from packet title counter so truncated windows never report false 100%', () => {
    const title = buildOnboardingEnvelopeTitle('ONB-261224-ZZ11', 'Tran Minh Khoi', 'Internal Employee NDA', 1, 3);
    expect(title).toBe('[ONB-261224-ZZ11 1/3] Tran Minh Khoi - Internal Employee NDA');
    const [packet] = groupOnboardingPackets([
      makeEnvelope({
        id: 'env-only-visible',
        title,
        status: 'completed',
      }),
    ]);
    expect(packet?.totalDocs).toBe(3);
    expect(packet?.completedDocs).toBe(1);
    expect(packet?.pendingDocs).toBe(2);
    expect(packet?.completionPct).toBe(33);
  });
});

describe('Wave 44A OnboardingPacketDrawer & ProgressStrip SSR (#12560)', () => {
  it('renders drawer with Workspace Team Member Picker, 3 pre-selected starters, 44px targets, and paired labels', () => {
    const html = renderLocale(
      <OnboardingPacketDrawer
        open
        onOpenChange={vi.fn()}
        slug="acme"
        currentUser={{ name: 'Le Thu Ha', email: 'ha.le@example.com' }}
        teamMembers={SAMPLE_TEAM}
        initialTemplates={[]}
      />,
      'vi',
    );

    expect(html).toContain('data-testid="sign-onboarding-packet-drawer"');
    expect(html).toContain('data-testid="sign-onboarding-team-list"');
    expect(html).toContain('Tran Minh Khoi');
    expect(html).toContain('Đã chọn 3/5 mẫu (tối thiểu 2)');
    expect(html).toContain('min-h-11');
    assertPairedLabels(html);
  });

  it('renders packet progress strip with signed vs pending counts, 1-click reminder, and AI-off support', () => {
    const envelopes: SignEnvelopeSummary[] = [
      makeEnvelope({
        id: 'env-1',
        title: '[ONB-261224-CD34] Tran Minh Khoi - Internal Employee NDA',
        status: 'completed',
      }),
      makeEnvelope({
        id: 'env-2',
        title: '[ONB-261224-CD34] Tran Minh Khoi - Employee Asset Handover Minute',
        status: 'sent',
      }),
    ];

    const htmlWithVy = renderLocale(
      <OnboardingPacketProgressStrip envelopes={envelopes} slug="acme" canAskVy onOpenDrawer={vi.fn()} />,
      'vi',
    );
    expect(htmlWithVy).toContain('data-testid="sign-onboarding-packets-strip"');
    expect(htmlWithVy).toContain('data-testid="sign-onboarding-packet-card-ONB-261224-CD34"');
    expect(htmlWithVy).toContain('data-testid="sign-onboarding-copy-reminder-ONB-261224-CD34"');
    expect(htmlWithVy).toContain('data-testid="sign-onboarding-vy-summary-btn-ONB-261224-CD34"');
    expect(htmlWithVy).toContain('Đã ký 1/2');
    expect(htmlWithVy).toContain('Còn 1 chờ ký');

    const htmlAiOff = renderLocale(
      <OnboardingPacketProgressStrip envelopes={envelopes} slug="acme" canAskVy={false} />,
      'en',
    );
    expect(htmlAiOff).toContain('1/2 signed');
    expect(htmlAiOff).toContain('1 pending');
    expect(htmlAiOff).toContain('Copy reminder');
    expect(htmlAiOff).not.toContain('sign-onboarding-vy-summary-btn');

    const htmlEmpty = renderLocale(
      <OnboardingPacketProgressStrip
        envelopes={[makeEnvelope({ id: 'env-other', title: 'Standard Contract' })]}
        slug="acme"
      />,
      'vi',
    );
    expect(htmlEmpty).toBe('');
  });

  it('maintains 100% VI/EN i18n key parity and zero em dashes in sign.onboardingPacket', () => {
    const enPacket = en.sign.onboardingPacket as Record<string, string>;
    const viPacket = viCatalog.sign.onboardingPacket as Record<string, string>;
    const enKeys = Object.keys(enPacket).sort();
    const viKeys = Object.keys(viPacket).sort();
    expect(viKeys).toEqual(enKeys);

    for (const key of enKeys) {
      expect(enPacket[key], `en.sign.onboardingPacket.${key}`).not.toContain('\u2014');
      expect(enPacket[key], `en.sign.onboardingPacket.${key}`).not.toContain('\u2013');
      expect(viPacket[key], `vi.sign.onboardingPacket.${key}`).not.toContain('\u2014');
      expect(viPacket[key], `vi.sign.onboardingPacket.${key}`).not.toContain('\u2013');
    }
  });
});
