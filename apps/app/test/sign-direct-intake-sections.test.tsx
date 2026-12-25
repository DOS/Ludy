// SPDX-License-Identifier: AGPL-3.0-only
// Unit and SSR component tests for eSign Wave 53B / Slice 185 (#12994):
//   - zSignDirectIntakeSchema contract validation (section, cccd, dropdown, checkbox, showWhen)
//   - isDirectIntakeFieldVisible & groupDirectIntakeSections
//   - validateDirectStartForm strict MST/CCCD/dropdown/checkbox validation & stripping hidden conditional fields
//   - SignDirectReadyView grouped section cards (<fieldset>/<legend>), live conditional hiding, min-h-11 targets
//   - DirectIntakeEditor 1-click B2B/Individual CCCD/Bank/Party Toggle presets & section/condition editors (VI/EN)
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import {
  zSignDirectIntakeSchema,
  type SignDirectIntakeField,
} from '@ludy/kernel-contract';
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

const {
  SignDirectReadyView,
  groupDirectIntakeSections,
  isDirectIntakeFieldVisible,
  validateDirectStartForm,
} = await import('../src/routes/sign-direct.tsx');
const {
  DirectIntakeEditor,
  VIETNAM_BANK_ACCOUNT_PRESETS,
  VIETNAM_INDIVIDUAL_CCCD_PRESETS,
  VIETNAM_PARTY_TYPE_OPTIONS,
  VIETNAM_PARTY_TYPE_TOGGLE_PRESETS,
} = await import('../src/components/sign/direct-intake-editor.tsx');

type ReadyView = Extract<PublicDirectSignViewState, { state: 'ready' }>;

function renderLocale(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  return renderToStaticMarkup(
    <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
      {node}
    </IntlProvider>,
  );
}

const CONDITIONAL_SCHEMA: SignDirectIntakeField[] = [
  ...VIETNAM_PARTY_TYPE_TOGGLE_PRESETS,
  ...VIETNAM_BANK_ACCOUNT_PRESETS,
  {
    key: 'confirm_terms',
    label: 'Tôi xác nhận thông tin trên là chính xác',
    type: 'checkbox',
    required: true,
    section: 'Xác nhận',
  },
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

describe('eSign Wave 53B Grouped Vietnam SME Intake Sections & Conditional Toggle (#12994)', () => {
  it('validates extended zSignDirectIntakeSchema contract rules cleanly', () => {
    expect(zSignDirectIntakeSchema.safeParse(CONDITIONAL_SCHEMA).success).toBe(true);

    // Dropdown without options is rejected.
    expect(
      zSignDirectIntakeSchema.safeParse([
        { key: 'bank_name', label: 'Ngân hàng', type: 'dropdown', required: true },
      ]).success,
    ).toBe(false);

    // Non-dropdown with options is rejected.
    expect(
      zSignDirectIntakeSchema.safeParse([
        { key: 'cccd_number', label: 'CCCD', type: 'cccd', required: true, options: ['A'] },
      ]).success,
    ).toBe(false);

    // Self-referential showWhen is rejected.
    expect(
      zSignDirectIntakeSchema.safeParse([
        {
          key: 'party_type',
          label: 'Tư cách',
          type: 'dropdown',
          required: true,
          options: ['A', 'B'],
          showWhen: { key: 'party_type', equals: 'A' },
        },
      ]).success,
    ).toBe(false);

    // Dangling showWhen key is rejected.
    expect(
      zSignDirectIntakeSchema.safeParse([
        {
          key: 'tax_code',
          label: 'MST',
          type: 'tax_code',
          required: true,
          showWhen: { key: 'missing_key', equals: 'B2B' },
        },
      ]).success,
    ).toBe(false);

    // Chained conditional showWhen (referencing another conditional field) is rejected.
    expect(
      zSignDirectIntakeSchema.safeParse([
        { key: 'a', label: 'A', type: 'text', required: true },
        { key: 'b', label: 'B', type: 'text', required: false, showWhen: { key: 'a', equals: '1' } },
        { key: 'c', label: 'C', type: 'text', required: false, showWhen: { key: 'b', equals: '2' } },
      ]).success,
    ).toBe(false);
  });

  it('evaluates live showWhen visibility and groups sections preserving first-seen order', () => {
    const schemaByKey = new Map(CONDITIONAL_SCHEMA.map((f) => [f.key, f]));
    const b2bValues = { party_type: VIETNAM_PARTY_TYPE_OPTIONS[0] };
    const visibleB2b = CONDITIONAL_SCHEMA.filter((f) =>
      isDirectIntakeFieldVisible(f, b2bValues, schemaByKey),
    );
    expect(visibleB2b.some((f) => f.key === 'tax_code')).toBe(true);
    expect(visibleB2b.some((f) => f.key === 'cccd_number')).toBe(false);

    const groups = groupDirectIntakeSections(visibleB2b);
    expect(groups.map((g) => g.section)).toEqual([
      'Tư cách ký kết',
      'Thông tin công ty (B2B)',
      'Tài khoản ngân hàng thanh toán',
      'Xác nhận',
    ]);
  });

  it('strictly validates CCCD/MST/dropdown/checkbox and strips hidden conditional values on submit', () => {
    // Rejects invalid CCCD (not 9 or 12 digits).
    const badCccd = validateDirectStartForm({
      name: 'Trần Văn B',
      email: '',
      emailRequired: false,
      intakeSchema: CONDITIONAL_SCHEMA,
      intakeValues: {
        party_type: VIETNAM_PARTY_TYPE_OPTIONS[1],
        cccd_number: '1234567',
        permanent_address: '45 Nguyễn Huệ, Q1',
        bank_name: 'Vietcombank',
        bank_account_number: '0123456789',
        bank_account_holder: 'TRAN VAN B',
        confirm_terms: 'true',
      },
    });
    expect(badCccd).toEqual({ ok: false, errorKey: 'intakeCccdError', errorFieldKey: 'cccd_number' });

    // Rejects invalid dropdown option.
    const badBank = validateDirectStartForm({
      name: 'Trần Văn B',
      email: '',
      emailRequired: false,
      intakeSchema: CONDITIONAL_SCHEMA,
      intakeValues: {
        party_type: VIETNAM_PARTY_TYPE_OPTIONS[1],
        cccd_number: '001090012345',
        permanent_address: '45 Nguyễn Huệ, Q1',
        bank_name: 'NotARealBank',
        bank_account_number: '0123456789',
        bank_account_holder: 'TRAN VAN B',
        confirm_terms: 'true',
      },
    });
    expect(badBank).toEqual({ ok: false, errorKey: 'intakeDropdownError', errorFieldKey: 'bank_name' });

    // Rejects unchecked required checkbox.
    const unchecked = validateDirectStartForm({
      name: 'Trần Văn B',
      email: '',
      emailRequired: false,
      intakeSchema: CONDITIONAL_SCHEMA,
      intakeValues: {
        party_type: VIETNAM_PARTY_TYPE_OPTIONS[1],
        cccd_number: '001090012345',
        permanent_address: '45 Nguyễn Huệ, Q1',
        bank_name: 'Vietcombank',
        bank_account_number: '0123456789',
        bank_account_holder: 'TRAN VAN B',
        confirm_terms: 'false',
      },
    });
    expect(unchecked).toEqual({
      ok: false,
      errorKey: 'intakeRequiredError',
      errorFieldKey: 'confirm_terms',
    });

    // When Individual (CCCD) is selected, stale B2B values (company_name, tax_code) are strictly stripped!
    const okIndividual = validateDirectStartForm({
      name: 'Trần Văn B',
      email: 'b@example.com',
      emailRequired: false,
      intakeSchema: CONDITIONAL_SCHEMA,
      intakeValues: {
        party_type: VIETNAM_PARTY_TYPE_OPTIONS[1],
        company_name: 'Stale Company Should Not Leak',
        tax_code: '0123456789',
        billing_address: 'Stale Address',
        representative_name: 'Stale Rep',
        cccd_number: '001090012345',
        permanent_address: '45 Nguyễn Huệ, Q1',
        bank_name: 'Techcombank',
        bank_account_number: '190300001111',
        bank_account_holder: 'TRAN VAN B',
        confirm_terms: 'true',
      },
    });
    expect(okIndividual.ok).toBe(true);
    if (okIndividual.ok) {
      expect(okIndividual.intakeValues).toEqual({
        party_type: VIETNAM_PARTY_TYPE_OPTIONS[1],
        cccd_number: '001090012345',
        permanent_address: '45 Nguyễn Huệ, Q1',
        bank_name: 'Techcombank',
        bank_account_number: '190300001111',
        bank_account_holder: 'TRAN VAN B',
        confirm_terms: 'true',
      });
      expect(okIndividual.intakeValues?.company_name).toBeUndefined();
      expect(okIndividual.intakeValues?.tax_code).toBeUndefined();
    }

    // Word merge template containing both branch variables (tax_code + cccd_number):
    // hidden branch variable is omitted from mergeValues so the signer is never blocked.
    const okDocx = validateDirectStartForm({
      name: 'Trần Văn B',
      email: 'b@example.com',
      emailRequired: false,
      mergeVariables: ['tax_code', 'cccd_number', 'bank_name'],
      intakeSchema: CONDITIONAL_SCHEMA,
      intakeValues: {
        party_type: VIETNAM_PARTY_TYPE_OPTIONS[1],
        cccd_number: '001090012345',
        permanent_address: '45 Nguyễn Huệ, Q1',
        bank_name: 'Vietcombank',
        bank_account_number: '0123456789',
        bank_account_holder: 'TRAN VAN B',
        confirm_terms: 'true',
      },
    });
    expect(okDocx.ok).toBe(true);
    if (okDocx.ok) {
      expect(okDocx.mergeValues).toEqual({
        cccd_number: '001090012345',
        bank_name: 'Vietcombank',
      });
      expect(okDocx.mergeValues?.tax_code).toBeUndefined();
    }

    // Checkbox controller defaults to 'false' when omitted; dropdown ignores restrictive maxLength.
    const checkboxSchema: SignDirectIntakeField[] = [
      { key: 'is_vat_exempt', label: 'Miễn VAT', type: 'checkbox', required: false },
      {
        key: 'vat_note',
        label: 'Ghi chú VAT',
        type: 'text',
        required: true,
        showWhen: { key: 'is_vat_exempt', equals: 'false' },
      },
      {
        key: 'short_max_dropdown',
        label: 'Ngân hàng',
        type: 'dropdown',
        required: true,
        maxLength: 5,
        options: ['Vietcombank', 'Techcombank'],
      },
    ];
    const okCheckboxDefault = validateDirectStartForm({
      name: 'Lê Thị D',
      email: '',
      emailRequired: false,
      intakeSchema: checkboxSchema,
      intakeValues: {
        vat_note: 'Áp dụng VAT 10%',
        short_max_dropdown: 'Vietcombank',
      },
    });
    expect(okCheckboxDefault.ok).toBe(true);
  });

  it('renders grouped <fieldset>/<legend> section cards with live conditional hiding and min-h-11 targets', () => {
    const html = renderLocale(
      <SignDirectReadyView
        viewState={makeReadyView({ intakeSchema: CONDITIONAL_SCHEMA })}
        name=""
        email=""
        intakeValues={{ party_type: VIETNAM_PARTY_TYPE_OPTIONS[1] }}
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
    expect(html).toContain('data-testid="direct-intake-section-card"');
    expect(html).toContain('<fieldset');
    expect(html).toContain('<legend');
    expect(html).toContain('Thông tin cá nhân / CTV');
    expect(html).toContain('Tài khoản ngân hàng thanh toán');
    expect(html).toContain('data-testid="direct-intake-input-cccd_number"');
    expect(html).toContain('data-testid="direct-intake-input-bank_name"');
    expect(html).toContain('data-testid="direct-intake-input-confirm_terms"');
    expect(html).toContain('inputMode="numeric"'.toLowerCase());
    expect(html).toContain('min-h-11');
    // Hidden B2B section & fields must not be rendered when Individual is selected.
    expect(html).not.toContain('Thông tin công ty (B2B)');
    expect(html).not.toContain('data-testid="direct-intake-input-tax_code"');
  });

  it('renders DirectIntakeEditor 1-click Vietnam SME presets & section/condition editors in VI and EN', () => {
    expect(VIETNAM_INDIVIDUAL_CCCD_PRESETS.some((f) => f.type === 'cccd')).toBe(true);
    expect(VIETNAM_BANK_ACCOUNT_PRESETS.some((f) => f.type === 'dropdown')).toBe(true);

    for (const locale of ['vi', 'en'] as const) {
      const html = renderLocale(
        <DirectIntakeEditor initialSchema={CONDITIONAL_SCHEMA} pending={false} onSave={() => {}} />,
        locale,
      );
      expect(html).toContain('data-testid="sign-tpl-intake-preset-all-btn"');
      expect(html).toContain('data-testid="sign-tpl-intake-preset-individual-btn"');
      expect(html).toContain('data-testid="sign-tpl-intake-preset-bank-btn"');
      expect(html).toContain('data-testid="sign-tpl-intake-preset-party-toggle-btn"');
      expect(html).toContain('data-testid="sign-tpl-intake-section-badge-tax_code"');
      expect(html).toContain('data-testid="sign-tpl-intake-showwhen-badge-tax_code"');
      expect(html).toContain('data-testid="sign-tpl-intake-section-input-tax_code"');
      expect(html).toContain('data-testid="sign-tpl-intake-sw-key-tax_code"');
    }
  });
});
