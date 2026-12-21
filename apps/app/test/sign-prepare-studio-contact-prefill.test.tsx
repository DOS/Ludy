// SPDX-License-Identifier: AGPL-3.0-only
// Unit, SSR (VI/EN), Dry-Run, and i18n parity tests for eSign Slice 96 (#9614):
// Contact Info auto-fill field presets and Sender Pre-Fill in the 3-pane Prepare Studio.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi as vitest } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viCatalog } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import {
  SIGN_FIELD_PREFILL_MAX_CHARS,
  normalizeFieldPrefillValue,
  type DraftFieldPlacement,
} from '../src/lib/sign-fields.ts';
import type { SignSignerRecord } from '../src/lib/sign-api.ts';
import {
  STUDIO_CONTACT_PRESETS,
  areFieldSnapshotsEqual,
  createFieldHistory,
  decodeStudioContactPresetDragPayload,
  decodeStudioDragPayload,
  encodeStudioContactPresetDragPayload,
  encodeStudioDragPayload,
  filterStudioContactPresets,
  matchCrmContactForSigner,
  pushFieldHistory,
  redoFieldHistory,
  resolveContactPresetPrefillValue,
  resolveUniqueContactFieldKey,
  undoFieldHistory,
  type StudioCrmContactContext,
} from '../src/lib/sign-prepare-studio.ts';
import { buildInitialDryRunSamples } from '../src/lib/sign-signer-dry-run.ts';

const aiState = vitest.hoisted(() => ({
  status: 'ready' as 'ready' | 'off' | 'budgetStop',
}));

vitest.mock('../src/lib/ai-availability.ts', () => ({
  useAiAvailability: () => ({
    status: aiState.status,
    resetAt: null,
    percent: null,
  }),
}));

vitest.mock('../src/lib/api-base.ts', () => ({
  serverOrigin: () => 'http://localhost:8080',
  apiBase: () => 'http://localhost',
  apiUrl: (path: string) => path,
  rpcUrl: () => 'http://localhost/api/rpc',
  apiFetch: vitest.fn(),
  apiErrorFromResponse: vitest.fn(),
  retryWhileBusy: vitest.fn(),
  getCurrentOrg: () => 'demo',
}));

vitest.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  return {
    queryClient: new QC({ defaultOptions: { queries: { retry: false } } }),
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
    getCurrentOrg: () => 'demo',
    orpc: {},
  };
});

vitest.mock('../src/lib/sign-pdf.ts', () => ({
  loadPdfDocument: vitest.fn(),
  PDF_UNSUPPORTED_IMAGE_DECODER_ERROR: 'PDF_UNSUPPORTED_IMAGE_DECODER_ERROR',
}));

import { FieldOverlayLayer } from '../src/components/sign/field-placer.tsx';
import { SignPrepareStudio } from '../src/components/sign/sign-prepare-studio.tsx';
import { SignSignerDryRunView } from '../src/components/sign/sign-signer-dry-run-dialog.tsx';

function makeField(overrides: Partial<DraftFieldPlacement> = {}): DraftFieldPlacement {
  return {
    localId: 'f-1',
    documentId: 'doc-1',
    signerId: 'signer-1',
    fieldType: 'text',
    pageNumber: 1,
    xNorm: 0.1,
    yNorm: 0.2,
    wNorm: 0.24,
    hNorm: 0.052,
    label: 'Họ tên',
    required: true,
    proposedByAi: false,
    options: null,
    fieldKey: 'contact_full_name',
    condition: null,
    formula: null,
    prefillValue: null,
    ...overrides,
  };
}

function makeSigner(overrides: Partial<SignSignerRecord> = {}): SignSignerRecord {
  return {
    id: 'signer-1',
    routingOrder: 1,
    signerRole: 'signer',
    roleLabel: 'Giám đốc',
    name: 'Nguyễn Văn A',
    email: 'vana@example.test',
    phone: '0901234567',
    deliveryMode: 'email',
    requireEmailOtp: false,
    status: 'waiting',
    tokenLastRemindedAt: null,
    viewedAt: null,
    signedAt: null,
    declinedAt: null,
    declineReason: null,
    otpVerifiedAt: null,
    signatureKind: null,
    consentAcceptedAt: null,
    createdAt: '2026-12-17T00:00:00Z',
    updatedAt: '2026-12-17T00:00:00Z',
    ...overrides,
  };
}

function renderWithIntl(locale: 'vi' | 'en', node: ReactNode): string {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('Slice 96 Contact Info presets & Sender Pre-Fill helpers (#9614)', () => {
  it('defines all 5 Contact Info presets as text fields with deterministic fieldKey', () => {
    expect(STUDIO_CONTACT_PRESETS.map((p) => p.id)).toEqual([
      'full_name',
      'email',
      'company',
      'title',
      'phone',
    ]);
    expect(STUDIO_CONTACT_PRESETS.map((p) => p.fieldKey)).toEqual([
      'contact_full_name',
      'contact_email',
      'contact_company',
      'contact_title',
      'contact_phone',
    ]);
    for (const preset of STUDIO_CONTACT_PRESETS) {
      expect(preset.fieldType).toBe('text');
    }
  });

  it('filters Contact Info presets with Vietnamese diacritic-insensitive search', () => {
    const labels: Record<string, string> = {
      full_name: 'Họ tên',
      email: 'Email',
      company: 'Công ty',
      title: 'Chức danh',
      phone: 'Số điện thoại',
    };
    const byDiacritic = filterStudioContactPresets(STUDIO_CONTACT_PRESETS, 'chuc danh', (id) => labels[id]!);
    expect(byDiacritic.map((p) => p.id)).toEqual(['title']);

    const byKey = filterStudioContactPresets(STUDIO_CONTACT_PRESETS, 'phone', (id) => labels[id]!);
    expect(byKey.map((p) => p.id)).toEqual(['phone']);
  });

  it('encodes and decodes contact preset drag payloads separately from standard field drag payloads', () => {
    const contactPayload = encodeStudioContactPresetDragPayload('company');
    expect(decodeStudioContactPresetDragPayload(contactPayload)).toBe('company');
    expect(decodeStudioDragPayload(contactPayload)).toBeNull();

    const fieldPayload = encodeStudioDragPayload('signature');
    expect(decodeStudioDragPayload(fieldPayload)).toBe('signature');
    expect(decodeStudioContactPresetDragPayload(fieldPayload)).toBeNull();
    expect(decodeStudioContactPresetDragPayload('ludy-sign-contact:unknown')).toBeNull();
  });

  it('auto-populates all 5 presets from active signer and matched CRM contact context', () => {
    const signer = makeSigner();
    const crmContacts: StudioCrmContactContext[] = [
      {
        kind: 'person',
        name: 'Nguyễn Văn A',
        email: 'VANA@EXAMPLE.TEST',
        phone: '0901-234-567',
        jobTitle: 'Tổng Giám Đốc',
        company: { name: 'Công ty TNHH Minh Phát' },
      },
    ];

    expect(matchCrmContactForSigner(signer, crmContacts)?.company?.name).toBe('Công ty TNHH Minh Phát');
    expect(resolveContactPresetPrefillValue('full_name', signer, crmContacts)).toBe('Nguyễn Văn A');
    expect(resolveContactPresetPrefillValue('email', signer, crmContacts)).toBe('vana@example.test');
    expect(resolveContactPresetPrefillValue('company', signer, crmContacts)).toBe('Công ty TNHH Minh Phát');
    expect(resolveContactPresetPrefillValue('title', signer, crmContacts)).toBe('Tổng Giám Đốc');
    expect(resolveContactPresetPrefillValue('phone', signer, crmContacts)).toBe('0901234567');

    // Deterministic fallback to signer roleLabel when CRM has no match.
    expect(resolveContactPresetPrefillValue('title', signer, [])).toBe('Giám đốc');
    expect(resolveContactPresetPrefillValue('company', signer, [])).toBeNull();
  });

  it('normalizes prefill values by stripping control chars and enforcing the 500-char limit', () => {
    expect(normalizeFieldPrefillValue('  Hello\t\nWorld  ')).toBe('Hello World');
    expect(normalizeFieldPrefillValue('   ')).toBeNull();
    expect(normalizeFieldPrefillValue(null)).toBeNull();
    const longInput = 'a'.repeat(SIGN_FIELD_PREFILL_MAX_CHARS + 50);
    expect(normalizeFieldPrefillValue(longInput)?.length).toBe(SIGN_FIELD_PREFILL_MAX_CHARS);
  });

  it('deduplicates deterministic contact field keys when placing multiple contact fields', () => {
    const existing = new Set(['contact_email', 'contact_email_2']);
    expect(resolveUniqueContactFieldKey('contact_full_name', existing)).toBe('contact_full_name');
    expect(resolveUniqueContactFieldKey('contact_email', existing)).toBe('contact_email_3');
  });

  it('preserves and reverts prefillValue across Undo/Redo snapshots', () => {
    const initial = [makeField({ prefillValue: 'Nguyễn Văn A' })];
    const edited = [makeField({ prefillValue: 'Trần Thị B' })];
    const cleared = [makeField({ prefillValue: null })];

    expect(areFieldSnapshotsEqual(initial, edited)).toBe(false);
    expect(areFieldSnapshotsEqual(edited, cleared)).toBe(false);

    let history = createFieldHistory(initial);
    history = pushFieldHistory(history, edited);
    history = pushFieldHistory(history, cleared);
    expect(history.present[0]?.prefillValue).toBeNull();

    history = undoFieldHistory(history);
    expect(history.present[0]?.prefillValue).toBe('Trần Thị B');

    history = undoFieldHistory(history);
    expect(history.present[0]?.prefillValue).toBe('Nguyễn Văn A');

    history = redoFieldHistory(history);
    expect(history.present[0]?.prefillValue).toBe('Trần Thị B');
  });
});

describe('Slice 96 SSR rendering & Dry-Run prefill preview (#9614)', () => {
  it('renders Contact Info 2-column preset group, Sender Pre-Fill toggle, and live canvas preview in VI and EN', () => {
    const signer = makeSigner();
    const prefilledField = makeField({
      localId: 'f-name',
      label: 'Họ tên',
      prefillValue: 'Nguyễn Văn A',
    });

    for (const locale of ['vi', 'en'] as const) {
      const html = renderWithIntl(
        locale,
        <SignPrepareStudio
          open
          onClose={vitest.fn()}
          orgKey="demo"
          envelopeTitle="Hợp đồng dịch vụ"
          pdfBytes={null}
          pageNumber={1}
          pageCount={1}
          scale={1}
          onPageChange={vitest.fn()}
          onScaleChange={vitest.fn()}
          documents={[]}
          activeDocKey="doc-1"
          onSelectDocument={vitest.fn()}
          signers={[signer]}
          activeSignerId={signer.id}
          onSelectSigner={vitest.fn()}
          fields={[prefilledField]}
          fieldsOnDoc={[prefilledField]}
          proposals={[]}
          selectedFieldId={prefilledField.localId}
          onSelectField={vitest.fn()}
          onAddField={vitest.fn()}
          onAddContactPreset={vitest.fn()}
          onUpdateFieldPrefill={vitest.fn()}
          onUpdateFieldBox={vitest.fn()}
          onDeleteField={vitest.fn()}
          onApplyProposal={vitest.fn()}
          onDismissProposal={vitest.fn()}
          onAddAttachmentPack={vitest.fn()}
          initialAllPosition="bottom-right"
          onChangeInitialAllPosition={vitest.fn()}
          initialAllScope="preceding"
          onChangeInitialAllScope={vitest.fn()}
          onInitialAllPrecedingPages={vitest.fn()}
          signingSignersCount={1}
          onInitialAllSigners={vitest.fn()}
          initialCoverage={{ coveredPages: 0, targetPages: 0 }}
          docInitialsCount={0}
          onClearPlacedInitials={vitest.fn()}
          canUndo={false}
          canRedo={false}
          onUndo={vitest.fn()}
          onRedo={vitest.fn()}
          snappingEnabled
          onToggleSnapping={vitest.fn()}
          fieldsDirty={false}
          savingFields={false}
          onSaveDraft={vitest.fn()}
          canSend={false}
          onOpenSend={vitest.fn()}
          inspectorContent={<div data-testid="mock-inspector" />}
        />,
      );

      expect(html).toContain('data-testid="studio-palette-group-contact"');
      expect(html).toContain('data-testid="palette-contact-full_name"');
      expect(html).toContain('data-testid="palette-contact-email"');
      expect(html).toContain('data-testid="palette-contact-company"');
      expect(html).toContain('data-testid="palette-contact-title"');
      expect(html).toContain('data-testid="palette-contact-phone"');
      expect(html).toContain('data-testid="studio-prefill-mode-toggle"');
    }

    const overlayHtml = renderWithIntl(
      'vi',
      <FieldOverlayLayer
        pageNumber={1}
        fields={[prefilledField]}
        proposals={[]}
        signers={[signer]}
        selectedFieldId={prefilledField.localId}
        editable
        onSelectField={vitest.fn()}
        onUpdateFieldBox={vitest.fn()}
        onDeleteField={vitest.fn()}
        onApplyProposal={vitest.fn()}
        onDismissProposal={vitest.fn()}
      />,
    );
    expect(overlayHtml).toContain('data-testid="placed-field-prefill-f-name"');
    expect(overlayHtml).toContain('Nguyễn Văn A');
  });

  it('displays sender pre-filled text values and badge in SignSignerDryRunView', () => {
    const dryRunFields = [
      {
        id: 'f-company',
        signerId: 'signer-1',
        documentId: 'doc-1',
        fieldKey: 'contact_company',
        fieldType: 'text' as const,
        pageNumber: 1,
        xNorm: 0.1,
        yNorm: 0.2,
        label: 'Công ty',
        required: true,
        valueText: 'Công ty TNHH Minh Phát',
      },
    ];
    const samples = buildInitialDryRunSamples(dryRunFields);
    expect(samples['f-company']?.valueText).toBe('Công ty TNHH Minh Phát');

    const html = renderWithIntl(
      'vi',
      <SignSignerDryRunView
        roles={[
          {
            id: 'signer-1',
            signerRole: 'signer',
            roleLabel: 'Khách hàng',
            name: 'Nguyễn Văn A',
            routingOrder: 1,
            deliveryMode: 'link',
            requireEmailOtp: false,
          },
        ]}
        activeRoleId="signer-1"
        viewport="desktop"
        onSelectRole={vitest.fn()}
        onSelectViewport={vitest.fn()}
        previewLanguage="vi"
        onSelectLanguage={vitest.fn()}
        fields={dryRunFields}
        documents={[{ id: 'doc-1', docIndex: 1, title: 'Hợp đồng.pdf', pageCount: 1 }]}
        fallbackTitle="Hợp đồng.pdf"
        routingMode="parallel"
        samples={samples}
        onUpdateSample={vitest.fn()}
        onResetSamples={vitest.fn()}
        announcement=""
        vyState={{ phase: 'idle' }}
        aiOffOrBudgetStop={false}
        onRunVyCheck={vitest.fn()}
      />,
    );

    expect(html).toContain('Công ty TNHH Minh Phát');
    expect(html).toContain('data-testid="sign-dry-run-prefilled-f-company"');
    expect(html).toContain('Đã điền sẵn');
  });

  it('maintains VI and EN i18n key parity for Contact Info presets and Sender Pre-Fill', () => {
    const viStudio = viCatalog.sign.prepareStudio;
    const enStudio = en.sign.prepareStudio;
    expect(Object.keys(viStudio.groups).sort()).toEqual(Object.keys(enStudio.groups).sort());
    expect(Object.keys(viStudio.contactPresets).sort()).toEqual(Object.keys(enStudio.contactPresets).sort());
    expect(Object.keys(viStudio.senderPrefill).sort()).toEqual(Object.keys(enStudio.senderPrefill).sort());
  });
});
