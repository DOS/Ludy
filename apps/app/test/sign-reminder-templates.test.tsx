// SPDX-License-Identifier: AGPL-3.0-only
// Unit & SSR tests for eSign Slice 46 (#8019, Refs #3318, #3319):
//   - Single-pass placeholder interpolation & sanitization against control/bidi/brace injection
//   - Deterministic Vietnamese/English contract category inference
//   - SignReminderTemplatesView SSR rendering for owner/admin vs member/viewer with paired labels
//   - Template picker integration in SignSmartRemindDialog and SignSignerProgressPanelView
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { SignReminderSettings } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viCatalog } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import {
  SIGN_REMINDER_TEMPLATE_PLACEHOLDERS,
  getDefaultReminderTemplate,
  inferContractReminderCategory,
  interpolateReminderTemplate,
  isCategoryCustomized,
  resolveReminderTemplate,
} from '../src/lib/sign-reminder-templates.ts';

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    Link: ({ children, to }: { children?: ReactNode; to: string }) => createElement('a', { href: to }, children),
    useParams: () => ({ slug: 'acme' }),
    useNavigate: () => vi.fn(),
  };
});

vi.mock('@ludy/ui/components/dialog', () => ({
  Dialog: ({ children }: { children?: ReactNode }) => children ?? null,
  DialogContent: ({ children }: { children?: ReactNode }) => children ?? null,
  DialogDescription: ({ children }: { children?: ReactNode }) => children ?? null,
  DialogFooter: ({ children }: { children?: ReactNode }) => children ?? null,
  DialogHeader: ({ children }: { children?: ReactNode }) => children ?? null,
  DialogTitle: ({ children }: { children?: ReactNode }) => children ?? null,
}));

vi.mock('../src/lib/api-base.ts', () => ({
  API_BASE: 'http://localhost:3000',
  apiUrl: (path: string) => `http://localhost:3000${path}`,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (options?: { input?: unknown }) => ({
            queryKey: options?.input === undefined ? path : [...path, options.input],
            queryFn: () => Promise.reject(new Error('not fetched')),
          });
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: new QC(),
    client: {},
    getCurrentOrg: () => 'acme',
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
  };
});

vi.mock('../src/lib/sign-api.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/sign-api.ts')>();
  return {
    ...actual,
    signApi: {
      ...actual.signApi,
      remindEnvelope: vi.fn(),
    },
  };
});

const {
  SignReminderTemplatesView,
  buildReminderTemplatesSavePayload,
  canManageSignReminderTemplates,
} = await import('../src/components/sign/sign-reminder-templates-card.tsx');
const { SignSmartRemindDialog } = await import('../src/components/sign/sign-smart-remind-dialog.tsx');
const {
  SignSignerProgressPanelView,
  resolveSignerProgressRemindOptions,
} = await import('../src/components/sign-signer-progress-panel.tsx');

const SAMPLE_SETTINGS: SignReminderSettings = {
  autoRemindEnabled: true,
  firstReminderDays: 3,
  repeatEveryDays: 3,
  maxReminders: 3,
  defaultReminderNote: null,
  defaultExpiryDays: 14,
  autoRemindBeforeExpiryDefault: true,
  zaloRemindEnabled: true,
  approvalThresholdEnabled: false,
  approvalThresholdVnd: null,
  reminderTemplates: {
    service_contract: {
      emailSubject: 'Nhắc ký dịch vụ: {{ten_hop_dong}}',
      emailBody: 'Kính gửi {{ten_nguoi_ky}}, vui lòng ký trước {{han_ky}}.',
      zaloMessage: 'Chào {{ten_nguoi_ky}}, {{ten_cong_ty}} nhắc ký {{ten_hop_dong}}.',
    },
  },
  version: 3,
  updatedAt: '2026-12-11T04:00:00.000Z',
};

function assertPairedLabels(html: string): void {
  const labelForMatches = new Set(Array.from(html.matchAll(/<label[^>]+for="([^"]+)"/g), (m) => m[1]!));
  for (const tagMatch of html.matchAll(/<(input|select|textarea)\b[^>]*>/g)) {
    const tag = tagMatch[0];
    if (tag.includes('type="hidden"')) continue;
    const idMatch = tag.match(/\bid="([^"]+)"/);
    expect(idMatch, `control missing id: ${tag}`).not.toBeNull();
    expect(labelForMatches.has(idMatch![1]!), `control missing paired <label for="${idMatch![1]}">`).toBe(true);
  }
}

function renderSsr(locale: 'vi' | 'en', node: ReactNode): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('eSign Slice 46 custom reminder message templates (#8019)', () => {
  it('interpolates placeholders in a single pass and strips braces, bidi, and control chars from values', () => {
    expect(SIGN_REMINDER_TEMPLATE_PLACEHOLDERS).toEqual([
      '{{ten_nguoi_ky}}',
      '{{ten_hop_dong}}',
      '{{han_ky}}',
      '{{ten_cong_ty}}',
    ]);

    const output = interpolateReminderTemplate(
      'Kính gửi {{ten_nguoi_ky}}, ký "{{ten_hop_dong}}" trước {{han_ky}} từ {{ten_cong_ty}}.',
      {
        signerName: 'An {{ten_cong_ty}}\u202E\u0007',
        contractTitle: 'Hợp đồng\nA',
        deadlineText: '30/06/2026',
        companyName: 'Ludy VN',
      },
      'vi',
    );

    expect(output).toBe('Kính gửi An ten_cong_ty, ký "Hợp đồng A" trước 30/06/2026 từ Ludy VN.');
    expect(output).not.toContain('{{');
    expect(output).not.toContain('\u202E');
    expect(output).not.toContain('\u0007');

    // Missing values use locale fallbacks.
    const fallbackEn = interpolateReminderTemplate(
      'Hi {{ten_nguoi_ky}}, sign {{ten_hop_dong}} by {{han_ky}} from {{ten_cong_ty}}.',
      {},
      'en',
    );
    expect(fallbackEn).toBe('Hi Customer, sign the document by the earliest convenience from our team.');
  });

  it('infers contract reminder categories deterministically from Vietnamese and English titles or sourceKind', () => {
    expect(inferContractReminderCategory('Thỏa thuận bảo mật thông tin NDA')).toBe('nda');
    expect(inferContractReminderCategory('Biên bản nghiệm thu và thanh lý giai đoạn 1')).toBe(
      'acceptance_liquidation',
    );
    expect(inferContractReminderCategory('Hợp đồng thuê mặt bằng văn phòng Q1')).toBe('lease_contract');
    expect(inferContractReminderCategory('Hợp đồng mua bán thiết bị 2026')).toBe('sales_purchase');
    expect(inferContractReminderCategory('Tài liệu khách hàng', 'crm_quote')).toBe('sales_purchase');
    expect(inferContractReminderCategory('Hợp đồng dịch vụ tư vấn triển khai')).toBe('service_contract');
    expect(inferContractReminderCategory('Tài liệu nội bộ chung')).toBe('general');
  });

  it('resolves custom templates with built-in defaults as fallback', () => {
    expect(isCategoryCustomized('service_contract', SAMPLE_SETTINGS.reminderTemplates)).toBe(true);
    expect(isCategoryCustomized('nda', SAMPLE_SETTINGS.reminderTemplates)).toBe(false);

    const resolvedCustom = resolveReminderTemplate('service_contract', SAMPLE_SETTINGS.reminderTemplates, 'vi');
    expect(resolvedCustom.emailSubject).toBe('Nhắc ký dịch vụ: {{ten_hop_dong}}');

    const defaultNdaEn = getDefaultReminderTemplate('nda', 'en');
    const resolvedNdaEn = resolveReminderTemplate('nda', SAMPLE_SETTINGS.reminderTemplates, 'en');
    expect(resolvedNdaEn).toEqual(defaultNdaEn);
  });

  it('renders SignReminderTemplatesView editable for owner/admin and read-only for member/viewer', () => {
    expect(canManageSignReminderTemplates('owner')).toBe(true);
    expect(canManageSignReminderTemplates('admin')).toBe(true);
    expect(canManageSignReminderTemplates('member')).toBe(false);
    expect(canManageSignReminderTemplates('viewer')).toBe(false);

    const htmlOwnerVi = renderSsr(
      'vi',
      <SignReminderTemplatesView role="owner" orgName="Công ty Minh Phát" saved={SAMPLE_SETTINGS} />,
    );
    expect(htmlOwnerVi).toContain('data-testid="sign-reminder-templates-card"');
    expect(htmlOwnerVi).toContain('data-testid="sign-reminder-templates-save-btn"');
    expect(htmlOwnerVi).toContain('data-testid="sign-reminder-template-preview"');
    expect(htmlOwnerVi).toContain('Công ty Minh Phát');
    expect(htmlOwnerVi).toContain('1/6 loại tùy chỉnh');
    expect(htmlOwnerVi).not.toContain('data-testid="sign-reminder-templates-readonly-banner"');
    assertPairedLabels(htmlOwnerVi);

    const htmlMemberEn = renderSsr(
      'en',
      <SignReminderTemplatesView role="member" saved={SAMPLE_SETTINGS} />,
    );
    expect(htmlMemberEn).toContain('data-testid="sign-reminder-templates-readonly-banner"');
    expect(htmlMemberEn).not.toContain('data-testid="sign-reminder-templates-save-btn"');
    expect(htmlMemberEn).toContain('1/6 customized');
    assertPairedLabels(htmlMemberEn);
  });

  it('renders template picker inside SignSmartRemindDialog and SignSignerProgressPanelView', () => {
    const dialogHtml = renderSsr(
      'vi',
      <SignSmartRemindDialog
        open
        onOpenChange={vi.fn()}
        envelopeId="01900000-0000-7000-8000-000000004601"
        docTitle="Hợp đồng thuê văn phòng 2026"
        signers={[
          {
            id: '01900000-0000-7000-8000-000000004602',
            routingOrder: 1,
            signerRole: 'signer',
            roleLabel: 'Bên thuê',
            name: 'Trần Minh',
            email: 'minh@example.test',
            phone: null,
            deliveryMode: 'email',
            requireEmailOtp: false,
            hasPasscode: false,
            passcodeHint: null,
            status: 'pending',
            delegationCount: 0,
            delegatedFromName: null,
            delegatedFromEmail: null,
            delegationReason: null,
            tokenLastRemindedAt: null,
            autoReminderCount: 0,
            lastAutoRemindedAt: null,
            viewedAt: null,
            signedAt: null,
            declinedAt: null,
            declineReason: null,
            signatureKind: null,
            otpVerifiedAt: null,
            consentAcceptedAt: null,
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
        ]}
        onSend={vi.fn(async () => ({}))}
      />,
    );
    expect(dialogHtml).toContain('data-testid="smart-remind-template-picker"');
    expect(dialogHtml).toContain('data-testid="smart-remind-apply-template-btn"');
    assertPairedLabels(dialogHtml);

    const progressHtml = renderSsr(
      'vi',
      <SignSignerProgressPanelView
        slug="acme"
        canWriteSign
        isLoading={false}
        isError={false}
        bucketFilter="all"
        onBucketFilterChange={vi.fn()}
        remindingSignerId={null}
        onRemind={vi.fn()}
        templateCategory="auto"
        onTemplateCategoryChange={vi.fn()}
      />,
    );
    expect(progressHtml).toContain('data-testid="signer-progress-template-picker"');
    expect(progressHtml).toContain('data-testid="signer-progress-template-select"');
    assertPairedLabels(progressHtml);

    expect(viCatalog.sign.reminderTemplates.categories.nda).toBeTruthy();
    expect(en.sign.reminderTemplates.categories.nda).toBeTruthy();
  });

  it('validates and preserves multi-category drafts when saving reminder templates', () => {
    const defaultNdaVi = getDefaultReminderTemplate('nda', 'vi');
    const saved = {
      lease_contract: {
        emailSubject: 'Nhắc ký thuê cũ: {{ten_hop_dong}}',
      },
      nda: {
        emailSubject: 'Nhắc ký NDA tùy chỉnh',
      },
    };
    const drafts = {
      service_contract: {
        emailSubject: 'Nhắc ký dịch vụ mới: {{ten_hop_dong}}',
        emailBody: 'Kính gửi {{ten_nguoi_ky}}, vui lòng ký trước {{han_ky}}.',
        zaloMessage: 'Chào {{ten_nguoi_ky}}, nhắc ký {{ten_hop_dong}}.',
      },
      sales_purchase: {
        emailSubject: 'Nhắc ký đơn hàng: {{ten_hop_dong}}',
        emailBody: 'Nội dung nhắc ký đơn hàng.',
        zaloMessage: 'Tin Zalo đơn hàng.',
      },
      // Reverted back to default: should be omitted from persisted map.
      nda: {
        emailSubject: defaultNdaVi.emailSubject,
        emailBody: defaultNdaVi.emailBody,
        zaloMessage: defaultNdaVi.zaloMessage,
      },
    };

    const result = buildReminderTemplatesSavePayload(saved, drafts, 'vi');
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.reminderTemplates.lease_contract).toEqual(saved.lease_contract);
      expect(result.reminderTemplates.service_contract?.emailSubject).toBe(
        'Nhắc ký dịch vụ mới: {{ten_hop_dong}}',
      );
      expect(result.reminderTemplates.sales_purchase?.emailSubject).toBe(
        'Nhắc ký đơn hàng: {{ten_hop_dong}}',
      );
      expect(result.reminderTemplates.nda).toBeUndefined();
    }

    const invalid = buildReminderTemplatesSavePayload(
      saved,
      {
        sales_purchase: {
          emailSubject: 'x'.repeat(201),
          emailBody: 'ok',
          zaloMessage: 'ok',
        },
      },
      'vi',
    );
    expect(invalid).toEqual({
      ok: false,
      field: 'emailSubject',
      max: 200,
      category: 'sales_purchase',
    });
  });

  it('preserves server defaults in auto mode when category is uncustomized, and sends overrides when customized or explicit', () => {
    const item = {
      signerName: 'Trần Minh',
      envelopeTitle: 'Hợp đồng dịch vụ 2026',
      expiresAt: '2026-06-30T10:00:00.000Z',
    };

    // Auto mode + uncustomized category -> undefined (server preserves defaultReminderNote).
    expect(
      resolveSignerProgressRemindOptions({
        templateCategory: 'auto',
        savedTemplates: {},
        item,
        deadlineText: '30/06/2026',
        locale: 'vi',
      }),
    ).toBeUndefined();

    // Auto mode + customized category -> returns interpolated subject/message.
    const autoCustom = resolveSignerProgressRemindOptions({
      templateCategory: 'auto',
      savedTemplates: SAMPLE_SETTINGS.reminderTemplates,
      item,
      deadlineText: '30/06/2026',
      locale: 'vi',
    });
    expect(autoCustom).toEqual({
      subject: 'Nhắc ký dịch vụ: Hợp đồng dịch vụ 2026',
      message: 'Kính gửi Trần Minh, vui lòng ký trước 30/06/2026.',
    });

    // Explicit category selection even when uncustomized -> returns built-in default interpolated.
    const explicitNda = resolveSignerProgressRemindOptions({
      templateCategory: 'nda',
      savedTemplates: {},
      item,
      deadlineText: '30/06/2026',
      locale: 'vi',
    });
    expect(explicitNda?.subject).toContain('Hợp đồng dịch vụ 2026');
    expect(explicitNda?.message).toContain('Trần Minh');
  });
});
