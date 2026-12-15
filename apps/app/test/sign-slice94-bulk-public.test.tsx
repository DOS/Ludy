// SPDX-License-Identifier: AGPL-3.0-only
// Unit and SSR tests for eSign Slice 94 (#8995): Calm Bulk Send progress overview
// and Public Direct Link / Template Hub mobile polish.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';
import {
  computeBulkBatchMetrics,
  filterPublicHubTemplates,
  foldPublicSearchText,
  resolveBulkWaitingFilterStatus,
  type SignBulkMetricRecipient,
} from '../src/lib/sign-bulk-public-ux.ts';
import { SignBulkProgressStrip } from '../src/components/sign/sign-bulk-progress-strip.tsx';
import { SignDirectOtpCard, SignDirectReadyView } from '../src/routes/sign-direct.tsx';
import { SignPublicHubDirectory } from '../src/routes/sign-public-hub.tsx';
import type { PublicDirectSignViewState, PublicHubTemplateItem } from '../src/lib/sign-api.ts';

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

const HERE = dirname(fileURLToPath(import.meta.url));

const SAMPLE_RECIPIENTS: readonly SignBulkMetricRecipient[] = [
  { status: 'sent' },
  { status: 'sent' },
  { status: 'queued' },
  { status: 'merging' },
  { status: 'failed' },
  { status: 'cancelled' },
];

const SAMPLE_HUB_ITEMS: readonly PublicHubTemplateItem[] = [
  {
    templateId: 'tpl-hd-dv',
    title: 'Hợp đồng dịch vụ',
    description: 'Biểu mẫu ký nhanh cho khách hàng SME',
    roleLabel: 'Khách hàng',
    signerRole: 'signer',
    pageCount: 2,
    requireEmailOtp: false,
    hasCountersigner: false,
  },
  {
    templateId: 'tpl-don-nghi',
    title: 'Đơn đề nghị nghỉ phép',
    description: 'Dành cho nhân sự gửi quản lý duyệt',
    roleLabel: 'Nhân viên',
    signerRole: 'approver',
    pageCount: 1,
    requireEmailOtp: true,
    hasCountersigner: true,
  },
  {
    templateId: 'tpl-nda',
    title: 'Thỏa thuận bảo mật thông tin',
    description: 'Cam kết không tiết lộ dữ liệu nội bộ',
    roleLabel: 'Đối tác',
    signerRole: 'signer',
    pageCount: 3,
    requireEmailOtp: false,
    hasCountersigner: false,
  },
];

describe('sign-bulk-public-ux pure helpers (Slice 94, #8995)', () => {
  it('computes deterministic bulk batch metrics and handles empty arrays cleanly', () => {
    expect(computeBulkBatchMetrics([])).toEqual({
      total: 0,
      completed: 0,
      waiting: 0,
      failed: 0,
      cancelled: 0,
      completionPercent: 0,
    });

    expect(computeBulkBatchMetrics(SAMPLE_RECIPIENTS)).toEqual({
      total: 6,
      completed: 2,
      waiting: 2,
      failed: 1,
      cancelled: 1,
      completionPercent: 33,
    });

    expect(
      computeBulkBatchMetrics([{ status: 'sent' }, { status: 'sent' }, { status: 'sent' }]),
    ).toEqual({
      total: 3,
      completed: 3,
      waiting: 0,
      failed: 0,
      cancelled: 0,
      completionPercent: 100,
    });
  });

  it('resolves waiting jump filter to queued first, then merging', () => {
    expect(resolveBulkWaitingFilterStatus([{ status: 'queued' }, { status: 'merging' }])).toBe('queued');
    expect(resolveBulkWaitingFilterStatus([{ status: 'sent' }, { status: 'merging' }])).toBe('merging');
    expect(resolveBulkWaitingFilterStatus([])).toBe('queued');
  });

  it('folds Vietnamese diacritics including đ/Đ -> d', () => {
    expect(foldPublicSearchText('Đơn Đề Nghị Nghỉ Phép')).toBe('don de nghi nghi phep');
    expect(foldPublicSearchText('  Hợp   đồng  dịch   vụ  ')).toBe('hop dong dich vu');
    expect(foldPublicSearchText('')).toBe('');
  });

  it('filters public hub templates by diacritic-folded title, description, and role label', () => {
    expect(filterPublicHubTemplates(SAMPLE_HUB_ITEMS, '')).toHaveLength(3);
    expect(filterPublicHubTemplates(SAMPLE_HUB_ITEMS, 'hop dong').map((i) => i.templateId)).toEqual(['tpl-hd-dv']);
    expect(filterPublicHubTemplates(SAMPLE_HUB_ITEMS, 'don de nghi').map((i) => i.templateId)).toEqual(['tpl-don-nghi']);
    expect(filterPublicHubTemplates(SAMPLE_HUB_ITEMS, 'du lieu noi bo').map((i) => i.templateId)).toEqual(['tpl-nda']);
    expect(filterPublicHubTemplates(SAMPLE_HUB_ITEMS, 'nhan vien').map((i) => i.templateId)).toEqual(['tpl-don-nghi']);
    expect(filterPublicHubTemplates(SAMPLE_HUB_ITEMS, 'khong ton tai')).toEqual([]);
  });
});

describe('Slice 94 SSR rendering & zero-AI public guarantees (#8995)', () => {
  it('renders SignBulkProgressStrip in vi and en with 4 pills, native progress bar, quick jumps, and empty live region', () => {
    for (const locale of ['vi', 'en'] as const) {
      const html = renderToStaticMarkup(
        <IntlProvider locale={locale} messages={catalog(locale)}>
          <SignBulkProgressStrip
            recipients={SAMPLE_RECIPIENTS}
            activeFilter="all"
            onSelectFilter={() => {}}
            resetKey="org-alpha\0batch-1"
          />
        </IntlProvider>,
      );

      expect(html).toContain('data-testid="sign-bulk-progress-strip"');
      expect(html).toContain('data-testid="sign-bulk-progress-bar"');
      expect(html).toContain('<progress');
      expect(html).toContain('33%');
      expect(html).toContain('data-testid="sign-bulk-metric-total"');
      expect(html).toContain('data-testid="sign-bulk-metric-completed"');
      expect(html).toContain('data-testid="sign-bulk-metric-waiting"');
      expect(html).toContain('data-testid="sign-bulk-metric-failed"');
      expect(html).toContain('data-testid="sign-bulk-quick-jump-failed"');
      expect(html).toContain('data-testid="sign-bulk-quick-jump-waiting"');
      expect(html).toContain('min-h-11');
      expect(html).toContain('data-testid="sign-bulk-progress-live-region"></div>');
    }
  });

  it('renders calm trust badge and 44px mobile touch targets on Direct Link OTP and Ready views', () => {
    const otpView: Extract<PublicDirectSignViewState, { state: 'otp_required' }> = {
      state: 'otp_required',
      orgName: 'Cong ty TNHH Minh Anh',
      title: 'Hợp đồng dịch vụ',
      description: 'Xác thực email trước khi ký',
      roleLabel: 'Khách hàng',
      signerRole: 'signer',
      requireEmailOtp: true,
    };

    const otpHtml = renderToStaticMarkup(
      <IntlProvider locale="vi" messages={catalog('vi')}>
        <SignDirectOtpCard
          viewState={otpView}
          email="khach@example.com"
          otpCode=""
          otpSent={false}
          maskedEmail={null}
          otpSending={false}
          otpVerifying={false}
          otpLocked={false}
          otpError={null}
          onEmailChange={() => {}}
          onOtpCodeChange={() => {}}
          onRequestOtp={() => {}}
          onVerifyOtp={() => {}}
        />
      </IntlProvider>,
    );

    expect(otpHtml).toContain('data-testid="sign-direct-otp"');
    expect(otpHtml).toContain('data-testid="sign-public-trust-badge"');
    expect(otpHtml).toContain('data-testid="direct-otp-request-btn"');
    expect(otpHtml).toContain('data-testid="direct-otp-verify-btn"');
    expect(otpHtml).toContain('min-h-11');

    const readyView: Extract<PublicDirectSignViewState, { state: 'ready' }> = {
      state: 'ready',
      orgName: 'Cong ty TNHH Minh Anh',
      title: 'Hợp đồng dịch vụ',
      description: 'Điền thông tin để bắt đầu ký',
      message: null,
      roleLabel: 'Khách hàng',
      signerRole: 'signer',
      emailRequired: true,
      requireEmailOtp: false,
      otpVerified: false,
      verifiedEmail: null,
      pageCount: 2,
      fieldCount: 3,
      hasCountersigner: false,
      countersignerRoleLabel: null,
    };

    const readyHtml = renderToStaticMarkup(
      <IntlProvider locale="vi" messages={catalog('vi')}>
        <SignDirectReadyView
          viewState={readyView}
          name=""
          email=""
          starting={false}
          startError={null}
          pdfBytes={null}
          loadingPdf={false}
          pdfError={null}
          pageNumber={1}
          scale={1}
          onNameChange={() => {}}
          onEmailChange={() => {}}
          onPageChange={() => {}}
          onScaleChange={() => {}}
          onStart={() => {}}
        />
      </IntlProvider>,
    );

    expect(readyHtml).toContain('data-testid="sign-direct-ready"');
    expect(readyHtml).toContain('data-testid="sign-public-trust-badge"');
    expect(readyHtml).toContain('data-testid="direct-start-btn"');
    expect(readyHtml).toContain('min-h-11');
  });

  it('shows search on SignPublicHubDirectory when >= 2 templates and omits search for single template', () => {
    const multiHtml = renderToStaticMarkup(
      <IntlProvider locale="vi" messages={catalog('vi')}>
        <SignPublicHubDirectory
          orgName="Cong ty Minh Anh"
          items={SAMPLE_HUB_ITEMS}
          onSelectTemplate={() => {}}
          resetKey="minh-anh"
        />
      </IntlProvider>,
    );
    expect(multiHtml).toContain('data-testid="sign-public-trust-badge"');
    expect(multiHtml).toContain('data-testid="sign-public-hub-search"');
    expect(multiHtml).toContain('data-testid="sign-public-hub-open-tpl-hd-dv"');
    expect(multiHtml).toContain('min-h-11');

    const singleHtml = renderToStaticMarkup(
      <IntlProvider locale="vi" messages={catalog('vi')}>
        <SignPublicHubDirectory
          orgName="Cong ty Minh Anh"
          items={[SAMPLE_HUB_ITEMS[0]!]}
          onSelectTemplate={() => {}}
          resetKey="minh-anh"
        />
      </IntlProvider>,
    );
    expect(singleHtml).toContain('data-testid="sign-public-trust-badge"');
    expect(singleHtml).not.toContain('data-testid="sign-public-hub-search"');
  });

  it('preserves zero-AI and zero-auth guarantees on public routes and helper module', () => {
    const helperSrc = readFileSync(resolve(HERE, '../src/lib/sign-bulk-public-ux.ts'), 'utf8');
    const directSrc = readFileSync(resolve(HERE, '../src/routes/sign-direct.tsx'), 'utf8');
    const hubSrc = readFileSync(resolve(HERE, '../src/routes/sign-public-hub.tsx'), 'utf8');

    for (const src of [helperSrc, directSrc, hubSrc]) {
      expect(src).not.toMatch(/packages\/agent|@ludy\/agent|orpc\.me\.|orpc\.ai\./);
      expect(src).not.toContain('—');
      expect(src).not.toContain('–');
    }
  });
});
