// SPDX-License-Identifier: AGPL-3.0-only
// Node SSR unit tests for Slice 21 PDF Form-First Direct Link Step 1 controls & validation (#7736).
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    Link: ({ children, to }: { children?: ReactNode; to: string }) => createElement('a', { href: to }, children),
    useNavigate: () => vi.fn(),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  return {
    orpc: {},
    queryClient: new QC(),
    client: {},
    clientForOrg: () => ({}),
    orglessClient: {},
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
    apiFetch: vi.fn(),
    fetchFile: vi.fn(),
    uploadFiles: vi.fn(),
  };
});

const { SignDirectReadyView, validateDirectStartForm } = await import('../src/routes/sign-direct.tsx');

function renderWithLocale(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  return renderToStaticMarkup(
    <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
      {node}
    </IntlProvider>,
  );
}

const SAMPLE_FORM_FIELDS = [
  { id: '01900000-0000-7000-8000-000000000001', fieldKey: 'phone', fieldType: 'text' as const, label: 'Số điện thoại', required: true, options: null },
  { id: '01900000-0000-7000-8000-000000000002', fieldKey: 'qty', fieldType: 'number' as const, label: 'Số lượng', required: true, options: null },
  { id: '01900000-0000-7000-8000-000000000003', fieldKey: 'plan', fieldType: 'dropdown' as const, label: 'Gói dịch vụ', required: true, options: ['Cơ bản', 'Nâng cao'] },
  { id: '01900000-0000-7000-8000-000000000004', fieldKey: 'agree', fieldType: 'checkbox' as const, label: 'Đồng ý điều khoản', required: true, options: null },
];

describe('Slice 21 PDF Form-First Direct Link UI (#7736)', () => {
  it('renders PDF form fields in Step 1 while preserving core testids', () => {
    const html = renderWithLocale(
      <SignDirectReadyView
        viewState={{
          state: 'ready',
          orgName: 'Công ty Mẫu S21',
          title: 'Phiếu đăng ký PDF',
          description: null,
          message: null,
          roleLabel: 'Khách hàng',
          signerRole: 'signer',
          emailRequired: false,
          requireEmailOtp: false,
          otpVerified: false,
          verifiedEmail: null,
          pageCount: 1,
          fieldCount: 5,
          mergeVariables: [],
          formFields: SAMPLE_FORM_FIELDS,
        }}
        name="Nguyễn Văn A"
        email="nguyenvana@example.com"
        fieldValues={{
          '01900000-0000-7000-8000-000000000001': { valueText: '0900000001' },
          '01900000-0000-7000-8000-000000000002': { valueText: '3' },
          '01900000-0000-7000-8000-000000000003': { valueText: 'Nâng cao' },
          '01900000-0000-7000-8000-000000000004': { valueChecked: true },
        }}
        starting={false}
        startError={null}
        pdfBytes={null}
        loadingPdf={false}
        pdfError={null}
        pageNumber={1}
        scale={1}
        onNameChange={() => undefined}
        onEmailChange={() => undefined}
        onPageChange={() => undefined}
        onScaleChange={() => undefined}
        onStart={(e) => e.preventDefault()}
      />,
      'vi',
    );

    expect(html).toContain('data-testid="direct-pdf-form-fields"');
    expect(html).toContain('data-testid="direct-form-field-01900000-0000-7000-8000-000000000001"');
    expect(html).toContain('data-testid="direct-form-field-01900000-0000-7000-8000-000000000003"');
    expect(html).toContain('data-testid="direct-form-field-01900000-0000-7000-8000-000000000004"');
    expect(html).toContain('data-testid="direct-recipient-name-input"');
    expect(html).toContain('data-testid="direct-start-btn"');
    expect(html).toContain('data-testid="sign-direct-pdf-preview"');
  });

  it('allows optional blank Step-1 pre-fill and validates numeric format cleanly in validateDirectStartForm', () => {
    const blankStep1 = validateDirectStartForm({
      name: 'Nguyễn Văn A',
      email: 'nguyenvana@example.com',
      emailRequired: false,
      formFields: SAMPLE_FORM_FIELDS,
      fieldValues: {},
    });
    expect(blankStep1).toEqual({
      ok: true,
      name: 'Nguyễn Văn A',
      email: 'nguyenvana@example.com',
      fieldValues: {},
    });

    const badNum = validateDirectStartForm({
      name: 'Nguyễn Văn A',
      email: 'nguyenvana@example.com',
      emailRequired: false,
      formFields: SAMPLE_FORM_FIELDS,
      fieldValues: {
        '01900000-0000-7000-8000-000000000001': { valueText: '0900000001' },
        '01900000-0000-7000-8000-000000000002': { valueText: '-5' },
        '01900000-0000-7000-8000-000000000003': { valueText: 'Cơ bản' },
        '01900000-0000-7000-8000-000000000004': { valueChecked: true },
      },
    });
    expect(badNum).toEqual({ ok: false, errorKey: 'pdfFormNumberError' });

    const valid = validateDirectStartForm({
      name: 'Nguyễn Văn A',
      email: 'nguyenvana@example.com',
      emailRequired: false,
      formFields: SAMPLE_FORM_FIELDS,
      fieldValues: {
        '01900000-0000-7000-8000-000000000001': { valueText: '0900000001' },
        '01900000-0000-7000-8000-000000000002': { valueText: '12.5' },
        '01900000-0000-7000-8000-000000000003': { valueText: 'Nâng cao' },
        '01900000-0000-7000-8000-000000000004': { valueChecked: true },
      },
    });
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.fieldValues?.['01900000-0000-7000-8000-000000000001']?.valueText).toBe('0900000001');
      expect(valid.fieldValues?.['01900000-0000-7000-8000-000000000004']?.valueChecked).toBe(true);
    }
  });
});
