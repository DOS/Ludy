// SPDX-License-Identifier: AGPL-3.0-only
// Unit and SSR tests for eSign Wave 37B / Slice 104 (#11264):
//   - validateDirectStartForm with structured intakeSchema & intakeValues
//   - SignDirectReadyView rendering mobile-friendly intake form (>= 44px touch targets, paired labels)
//   - Backward compatibility when intakeSchema is null
//   - DirectIntakeEditor rendering Vietnam B2B quick presets in VI/EN
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { SignDirectIntakeField } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import type { PublicDirectSignViewState } from '../src/lib/sign-api.ts';

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    Link: ({ children, to }: { children?: ReactNode; to: string }) => createElement('a', { href: to }, children),
    useParams: () => ({ slug: 'acme' }),
    useNavigate: () => vi.fn(),
  };
});

vi.mock('../src/lib/api-base.ts', () => ({
  apiBase: () => 'https://api.ludy.test',
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  return {
    orpc: {},
    queryClient: new QC(),
    client: {},
    getCurrentOrg: () => 'acme',
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    isStepUpRequired: () => false,
  };
});

const { SignDirectReadyView, validateDirectStartForm } = await import('../src/routes/sign-direct.tsx');
const { DirectIntakeEditor, VIETNAM_B2B_INTAKE_PRESETS } = await import(
  '../src/components/sign/direct-intake-editor.tsx'
);

type ReadyView = Extract<PublicDirectSignViewState, { state: 'ready' }>;

function renderLocale(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  return renderToStaticMarkup(
    <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
      {node}
    </IntlProvider>,
  );
}

const SAMPLE_SCHEMA: SignDirectIntakeField[] = [
  { key: 'company_name', label: 'Tên công ty', type: 'text', required: true, maxLength: 100 },
  { key: 'tax_code', label: 'Mã số thuế', type: 'tax_code', required: true, maxLength: 20 },
  { key: 'billing_address', label: 'Địa chỉ xuất hóa đơn', type: 'address', required: true, maxLength: 250 },
  { key: 'contact_email', label: 'Email kế toán', type: 'email', required: false, maxLength: 120 },
  { key: 'contract_date', label: 'Ngày hiệu lực', type: 'date', required: false, maxLength: 20 },
];

function makeReadyView(overrides: Partial<ReadyView> = {}): ReadyView {
  return {
    state: 'ready',
    orgName: 'Ludy Demo',
    title: 'Hợp đồng dịch vụ',
    description: 'Điền thông tin để tạo hợp đồng',
    message: null,
    roleLabel: 'Bên B',
    signerRole: 'signer',
    emailRequired: false,
    requireEmailOtp: false,
    otpVerified: false,
    verifiedEmail: null,
    pageCount: 1,
    fieldCount: 1,
    mergeVariables: [],
    formFields: [],
    intakeSchema: null,
    ...overrides,
  };
}

describe('eSign Wave 37B Direct Link Intake-to-Sign UI (#11264)', () => {
  it('validates intakeSchema values cleanly (required, tax_code, email, date, maxLength)', () => {
    const missing = validateDirectStartForm({
      name: 'Nguyễn Văn A',
      email: '',
      emailRequired: false,
      intakeSchema: SAMPLE_SCHEMA,
      intakeValues: { company_name: 'Công ty ABC' },
    });
    expect(missing).toEqual({ ok: false, errorKey: 'intakeRequiredError', errorFieldKey: 'tax_code' });

    const badMst = validateDirectStartForm({
      name: 'Nguyễn Văn A',
      email: '',
      emailRequired: false,
      intakeSchema: SAMPLE_SCHEMA,
      intakeValues: {
        company_name: 'Công ty ABC',
        tax_code: '12345',
        billing_address: '123 Lê Lợi, Q1',
      },
    });
    expect(badMst).toEqual({ ok: false, errorKey: 'intakeTaxCodeError', errorFieldKey: 'tax_code' });

    const badEmail = validateDirectStartForm({
      name: 'Nguyễn Văn A',
      email: '',
      emailRequired: false,
      intakeSchema: SAMPLE_SCHEMA,
      intakeValues: {
        company_name: 'Công ty ABC',
        tax_code: '0123456789',
        billing_address: '123 Lê Lợi, Q1',
        contact_email: 'not-an-email',
      },
    });
    expect(badEmail).toEqual({ ok: false, errorKey: 'intakeEmailError', errorFieldKey: 'contact_email' });

    const oversized = validateDirectStartForm({
      name: 'Nguyễn Văn A',
      email: '',
      emailRequired: false,
      intakeSchema: SAMPLE_SCHEMA,
      intakeValues: {
        company_name: 'A'.repeat(101),
        tax_code: '0123456789',
        billing_address: '123 Lê Lợi, Q1',
      },
    });
    expect(oversized).toEqual({ ok: false, errorKey: 'intakeMaxLengthError', errorFieldKey: 'company_name' });

    const ok = validateDirectStartForm({
      name: 'Nguyễn Văn A',
      email: 'a@example.com',
      emailRequired: false,
      intakeSchema: SAMPLE_SCHEMA,
      intakeValues: {
        company_name: '  Công ty ABC  ',
        tax_code: '0123456789-001',
        billing_address: '123 Lê Lợi, Q1',
        contact_email: 'ketoan@example.com',
        contract_date: '2026-12-21',
      },
    });
    expect(ok).toEqual({
      ok: true,
      name: 'Nguyễn Văn A',
      email: 'a@example.com',
      intakeValues: {
        company_name: 'Công ty ABC',
        tax_code: '0123456789-001',
        billing_address: '123 Lê Lợi, Q1',
        contact_email: 'ketoan@example.com',
        contract_date: '2026-12-21',
      },
    });
  });

  it('renders mobile-friendly intake form with paired labels and min-h-11 targets when intakeSchema is set', () => {
    const html = renderLocale(
      <SignDirectReadyView
        viewState={makeReadyView({ intakeSchema: SAMPLE_SCHEMA })}
        name=""
        email=""
        intakeValues={{}}
        starting={false}
        startError={null}
        pdfBytes={null}
        loadingPdf={false}
        pdfError={null}
        pageNumber={1}
        scale={1}
        onNameChange={() => {}}
        onEmailChange={() => {}}
        onIntakeValueChange={() => {}}
        onPageChange={() => {}}
        onScaleChange={() => {}}
        onStart={() => {}}
      />,
      'vi',
    );
    expect(html).toContain('data-testid="direct-intake-form-section"');
    expect(html).toContain('data-testid="direct-intake-input-company_name"');
    expect(html).toContain('data-testid="direct-intake-input-tax_code"');
    expect(html).toContain('for="direct-intake-company_name"');
    expect(html).toContain('for="direct-intake-tax_code"');
    expect(html).toContain('min-h-11');
  });

  it('omits intake form section when intakeSchema is null (backward compatibility)', () => {
    const html = renderLocale(
      <SignDirectReadyView
        viewState={makeReadyView({ intakeSchema: null })}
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
      />,
      'en',
    );
    expect(html).not.toContain('data-testid="direct-intake-form-section"');
  });

  it('renders DirectIntakeEditor with Vietnam B2B presets in both VI and EN', () => {
    expect(VIETNAM_B2B_INTAKE_PRESETS.map((p) => p.key)).toEqual([
      'company_name',
      'tax_code',
      'billing_address',
      'representative_name',
    ]);
    for (const locale of ['vi', 'en'] as const) {
      const html = renderLocale(
        <DirectIntakeEditor initialSchema={VIETNAM_B2B_INTAKE_PRESETS} pending={false} onSave={() => {}} />,
        locale,
      );
      expect(html).toContain('data-testid="sign-tpl-direct-intake-editor"');
      expect(html).toContain('data-testid="sign-tpl-intake-preset-all-btn"');
      expect(html).toContain('data-testid="sign-tpl-intake-item-company_name"');
      expect(html).toContain('data-testid="sign-tpl-intake-item-tax_code"');
      expect(html).toContain('data-testid="sign-tpl-intake-save-btn"');
    }
  });
});
