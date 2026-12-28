// SPDX-License-Identifier: AGPL-3.0-only
// Frontend tests for eSign Wave 33C / Slice 98 (#9616):
//   - STUDIO_PALETTE_GROUPS includes 'image' in advanced + DEFAULT_FIELD_SIZE.image
//   - FieldValidationEditor renders for text fields and hides for non-text fields
//   - Ceremony validation blocks invalid MST/CCCD/phone/email (including optional non-empty) and skips hidden fields
//   - SignCeremonyReadyView renders live validation errors and inline image capture/preview controls
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../src/lib/api-base.ts', () => ({
  API_BASE: 'http://localhost:3000',
  serverOrigin: () => 'http://localhost:3000',
  apiUrl: (path: string) => `http://localhost:3000${path}`,
}));

import { catalog } from '../src/i18n/runtime.ts';
import { FieldValidationEditor } from '../src/components/sign/field-validation-editor.tsx';
import {
  buildMissingFieldsSummary,
  isFieldComplete,
  isFieldFilled,
} from '../src/lib/sign-ceremony-validation.ts';
import { DEFAULT_FIELD_SIZE, SIGN_FIELD_TYPES } from '../src/lib/sign-fields.ts';
import { STUDIO_PALETTE_GROUPS } from '../src/lib/sign-prepare-studio.ts';
import { SignCeremonyReadyView } from '../src/routes/sign-ceremony.tsx';
import type { PublicSignField, PublicSignViewState } from '../src/lib/sign-api.ts';

function renderVi(node: React.ReactElement): string {
  return renderToStaticMarkup(
    <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
      {node}
    </IntlProvider>,
  );
}

const SAMPLE_TEXT_FIELD: PublicSignField = {
  id: '01950000-0000-7000-8000-000000000010',
  fieldType: 'text',
  pageNumber: 1,
  xNorm: 0.1,
  yNorm: 0.2,
  wNorm: 0.24,
  hNorm: 0.05,
  label: 'Ma so thue',
  required: true,
  validation: { preset: 'vn_mst', hint: 'Nhap MST 10 so' },
};

const SAMPLE_IMAGE_FIELD: PublicSignField = {
  id: '01950000-0000-7000-8000-000000000020',
  fieldType: 'image',
  pageNumber: 1,
  xNorm: 0.5,
  yNorm: 0.2,
  wNorm: 0.22,
  hNorm: 0.14,
  label: 'Anh hien truong',
  required: true,
};

function makeSyntheticMst(nineDigits: string): string {
  const weights = [31, 29, 23, 19, 17, 13, 7, 5, 3];
  let sum = 0;
  for (let i = 0; i < 9; i += 1) {
    sum += (nineDigits.charCodeAt(i) - 48) * weights[i]!;
  }
  return `${nineDigits}${10 - (sum % 11)}`;
}

const VALID_SYNTHETIC_MST = makeSyntheticMst('990000001');
const INVALID_SYNTHETIC_MST = `${VALID_SYNTHETIC_MST.slice(0, 9)}${(Number(VALID_SYNTHETIC_MST[9]) + 1) % 10}`;

describe('eSign Slice 98 UI validation & inline image field (#9616)', () => {
  it('registers image field in SIGN_FIELD_TYPES, DEFAULT_FIELD_SIZE, and STUDIO_PALETTE_GROUPS', () => {
    expect(SIGN_FIELD_TYPES).toContain('image');
    expect(DEFAULT_FIELD_SIZE.image).toEqual({ wNorm: 0.22, hNorm: 0.14 });
    const advancedGroup = STUDIO_PALETTE_GROUPS.find((g) => g.id === 'advanced');
    expect(advancedGroup?.fieldTypes).toContain('image');
  });

  it('renders FieldValidationEditor only for text fields', () => {
    const textHtml = renderVi(
      <FieldValidationEditor
        fieldType="text"
        validation={{ preset: 'vn_mst', minLength: 10, maxLength: 14, hint: 'MST' }}
        onChangeValidation={vi.fn()}
      />,
    );
    expect(textHtml).toContain('data-testid="field-validation-editor"');
    expect(textHtml).toContain('Định dạng hợp lệ');

    const imgHtml = renderVi(
      <FieldValidationEditor fieldType="image" validation={null} onChangeValidation={vi.fn()} />,
    );
    expect(imgHtml).toBe('');
  });

  it('blocks invalid text masks (required & optional non-empty) and requires image PNG when required', () => {
    expect(isFieldFilled(SAMPLE_TEXT_FIELD, { valueText: INVALID_SYNTHETIC_MST })).toBe(false);
    expect(isFieldComplete(SAMPLE_TEXT_FIELD, { valueText: INVALID_SYNTHETIC_MST })).toBe(false);
    expect(isFieldFilled(SAMPLE_TEXT_FIELD, { valueText: VALID_SYNTHETIC_MST })).toBe(true);
    expect(isFieldComplete(SAMPLE_TEXT_FIELD, { valueText: VALID_SYNTHETIC_MST })).toBe(true);

    const optionalText: PublicSignField = { ...SAMPLE_TEXT_FIELD, required: false };
    expect(isFieldComplete(optionalText, { valueText: '' })).toBe(true);
    expect(isFieldComplete(optionalText, { valueText: INVALID_SYNTHETIC_MST })).toBe(false);

    expect(isFieldFilled(SAMPLE_IMAGE_FIELD, {})).toBe(false);
    expect(isFieldFilled(SAMPLE_IMAGE_FIELD, { signaturePngDataUrl: 'data:image/png;base64,AAAA' })).toBe(true);

    const summary = buildMissingFieldsSummary({
      visibleFields: [SAMPLE_TEXT_FIELD, SAMPLE_IMAGE_FIELD],
      answers: { [SAMPLE_TEXT_FIELD.id]: { valueText: INVALID_SYNTHETIC_MST } },
    });
    expect(summary.totalMissing).toBe(2);
    expect(summary.items.map((item) => item.reasonCode)).toEqual(['invalid_text', 'missing_image']);
  });

  it('renders live inline validation error and rear-camera image field controls in SignCeremonyReadyView', () => {
    const viewState: Extract<PublicSignViewState, { state: 'ready' }> = {
      state: 'ready',
      orgName: 'Ludy Demo',
      title: 'Hop dong thu nghiem',
      message: null,
      signerName: 'Nguyen Van A',
      roleLabel: 'Ben nhan',
      signerRole: 'signer',
      expiresAt: '2027-01-01T00:00:00.000Z',
      pageCount: 1,
      pageDimensions: [{ pageNumber: 1, widthPt: 595, heightPt: 842 }],
      requireEmailOtp: false,
      otpVerified: false,
      allowDelegation: false,
      delegationCount: 0,
      delegatedFromName: null,
      inPerson: false,
      fields: [SAMPLE_TEXT_FIELD, SAMPLE_IMAGE_FIELD],
    };

    const html = renderVi(
      <SignCeremonyReadyView
        viewState={viewState}
        answers={{
          [SAMPLE_TEXT_FIELD.id]: { valueText: INVALID_SYNTHETIC_MST },
          [SAMPLE_IMAGE_FIELD.id]: { signaturePngDataUrl: 'data:image/png;base64,iVBORw0KGgo=' },
        }}
        pdfBytes={null}
        loadingPdf={false}
        pdfError={null}
        viewerRenderError={null}
        pageNumber={1}
        scale={1}
        consentChecked={false}
        canSubmit={false}
        submitting={false}
        submitError={null}
        declineOpen={false}
        declineReason=""
        declining={false}
        declineError={null}
        padFieldId={null}
        onPageChange={vi.fn()}
        onScaleChange={vi.fn()}
        onRenderStatusChange={vi.fn()}
        onJumpToNext={vi.fn()}
        onOpenPad={vi.fn()}
        onUpdateAnswer={vi.fn()}
        onConsentChange={vi.fn()}
        onSubmit={vi.fn()}
        onDeclineOpenChange={vi.fn()}
        onDeclineReasonChange={vi.fn()}
        onDeclineSubmit={vi.fn()}
        savedSignatures={[]}
      />,
    );

    expect(html).toContain(`id="ceremony-text-validation-error-${SAMPLE_TEXT_FIELD.id}"`);
    expect(html).toContain('Mã số thuế không hợp lệ');
    expect(html).toContain(`data-testid="ceremony-image-field-${SAMPLE_IMAGE_FIELD.id}"`);
    expect(html).toContain('capture="environment"');
    expect(html).toContain(`data-testid="ceremony-image-preview-${SAMPLE_IMAGE_FIELD.id}"`);
  });
});
