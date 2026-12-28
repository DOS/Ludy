// SPDX-License-Identifier: AGPL-3.0-only
// Unit, SSR (VI/EN), and i18n parity tests for eSign Slice 89 (#8933):
// Full-screen 3-pane Template Prepare Studio on /sign/templates.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi as vitest } from 'vitest';
import type { SignTemplateSuggestedField } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viCatalog } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import type { SignTemplateDocumentSummary, SignTemplateRoleRecord } from '../src/lib/sign-api.ts';
import type { DraftFieldPlacement } from '../src/lib/sign-fields.ts';
import {
  buildQuickRolesSavePayload,
  buildTemplateFieldDraft,
  buildTemplateFieldsFromVySuggestions,
  canOpenTemplateStudio,
  clearTemplateDocInitials,
  computeTemplateInitialCoverage,
  nextTemplateQuickRoleKey,
  toStudioDocKey,
  toStudioDocumentsFromTemplateDocs,
  toStudioProposalsFromVyTemplateFields,
  toStudioSignersFromTemplateRoles,
} from '../src/lib/sign-template-studio.ts';
import { parseSignTemplatesSearch } from '../src/lib/sign-templates-search.ts';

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

import { SignTemplateStudioAdapter } from '../src/components/sign/sign-template-studio-adapter.tsx';

function makeRole(overrides: Partial<SignTemplateRoleRecord> = {}): SignTemplateRoleRecord {
  return {
    id: 'role-1',
    roleKey: 'r1',
    signerRole: 'signer',
    roleLabel: 'Bên A (Khách hàng)',
    routingOrder: 1,
    deliveryMode: 'link',
    requireEmailOtp: false,
    fixedUserId: null,
    ...overrides,
  };
}

function makeDoc(overrides: Partial<SignTemplateDocumentSummary> = {}): SignTemplateDocumentSummary {
  return {
    id: 'doc-uuid-1',
    docIndex: 1,
    title: 'Hợp đồng dịch vụ',
    fileId: 'file-1',
    sourceSha256: 'abc123',
    inspectStatus: 'passed',
    inspectError: null,
    pageCount: 3,
    pageDimensions: null,
    detectedTags: [],
    sizeBytes: 12000,
    createdAt: '2026-12-15T00:00:00Z',
    updatedAt: '2026-12-15T00:00:00Z',
    ...overrides,
  };
}

function makeField(overrides: Partial<DraftFieldPlacement> = {}): DraftFieldPlacement {
  return {
    localId: 'tf-1',
    docIndex: 1,
    signerId: 'role-1',
    fieldType: 'signature',
    pageNumber: 1,
    xNorm: 0.1,
    yNorm: 0.2,
    wNorm: 0.24,
    hNorm: 0.08,
    label: 'Chữ ký bên A',
    required: true,
    proposedByAi: false,
    fontSizePt: null,
    options: null,
    fieldKey: 'signature_1',
    condition: null,
    formula: null,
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

describe('sign-template-studio helpers (#8933)', () => {
  it('strictly gates Template Studio access: writers on draft/active only; viewers and archived blocked', () => {
    expect(canOpenTemplateStudio({ status: 'draft', role: 'owner', canWriteSign: true })).toBe(true);
    expect(canOpenTemplateStudio({ status: 'active', role: 'admin', canWriteSign: true })).toBe(true);
    expect(canOpenTemplateStudio({ status: 'draft', role: 'member', canWriteSign: true })).toBe(true);

    expect(canOpenTemplateStudio({ status: 'draft', role: 'viewer', canWriteSign: true })).toBe(false);
    expect(canOpenTemplateStudio({ status: 'active', role: 'viewer', canWriteSign: false })).toBe(false);
    expect(canOpenTemplateStudio({ status: 'archived', role: 'owner', canWriteSign: true })).toBe(false);
    expect(canOpenTemplateStudio({ status: 'draft', role: null, canWriteSign: true })).toBe(false);
    expect(canOpenTemplateStudio({ status: null, role: 'owner', canWriteSign: true })).toBe(false);
  });

  it('parses ?studio=1 alongside ?template=<uuid> without breaking invalid inputs', () => {
    expect(parseSignTemplatesSearch({ studio: '1' })).toEqual({ studio: '1' });
    expect(parseSignTemplatesSearch({ studio: 1 })).toEqual({ studio: '1' });
    expect(parseSignTemplatesSearch({ studio: '0' })).toEqual({});
    expect(
      parseSignTemplatesSearch({
        template: '01900000-0000-7000-8000-000000008933',
        studio: '1',
      }),
    ).toEqual({
      template: '01900000-0000-7000-8000-000000008933',
      studio: '1',
    });
  });

  it('maps template roles and multi-doc bundle documents into Studio structures cleanly', () => {
    const roles = [
      makeRole({ id: 'r1-id', roleKey: 'r1', roleLabel: 'Khách hàng', signerRole: 'signer' }),
      makeRole({ id: 'r2-id', roleKey: 'r2', roleLabel: 'Giám đốc', signerRole: 'approver', routingOrder: 2 }),
      makeRole({ id: 'r3-id', roleKey: 'r3', roleLabel: 'Kế toán', signerRole: 'cc', routingOrder: 3 }),
    ];
    const signers = toStudioSignersFromTemplateRoles(roles);
    expect(signers).toHaveLength(3);
    expect(signers[0]?.name).toBe('Khách hàng');
    expect(signers[1]?.signerRole).toBe('approver');
    expect(signers[2]?.signerRole).toBe('cc');

    const docs = [
      makeDoc({ id: null, docIndex: 1, title: 'Hợp đồng chính' }),
      makeDoc({ id: 'doc-2-id', docIndex: 2, title: 'Phụ lục giá' }),
    ];
    const studioDocs = toStudioDocumentsFromTemplateDocs(docs);
    expect(studioDocs[0]?.id).toBe('doc-1');
    expect(studioDocs[1]?.id).toBe('doc-2-id');
    expect(toStudioDocKey(1, docs)).toBe('doc-1');
    expect(toStudioDocKey(2, docs)).toBe('doc-2-id');
  });

  it('builds template field drafts for both click-add and drag-drop coordinates with clamping and unique keys', () => {
    const existing = [makeField({ localId: 'f1', fieldKey: 'signature', pageNumber: 1 })];
    const dropped = buildTemplateFieldDraft({
      localId: 'f2',
      docIndex: 2,
      roleId: 'role-1',
      fieldType: 'signature',
      pageNumber: 1,
      existingOnDoc: [],
      existingAll: existing,
      coords: { pageNumber: 2, xCenterNorm: 0.99, yCenterNorm: 0.01 },
      defaultAttachmentLabel: 'CCCD',
      defaultChoiceOptions: ['Lựa chọn 1', 'Lựa chọn 2'],
    });
    expect(dropped.docIndex).toBe(2);
    expect(dropped.pageNumber).toBe(2);
    expect(dropped.xNorm + dropped.wNorm).toBeLessThanOrEqual(1);
    expect(dropped.yNorm).toBeGreaterThanOrEqual(0);
    expect(dropped.fieldKey).not.toBe('signature');

    const dropdown = buildTemplateFieldDraft({
      localId: 'f3',
      docIndex: 1,
      roleId: 'role-1',
      fieldType: 'dropdown',
      pageNumber: 1,
      existingOnDoc: existing,
      existingAll: existing,
      defaultAttachmentLabel: 'CCCD',
      defaultChoiceOptions: ['Option 1', 'Option 2'],
    });
    expect(dropdown.options).toEqual(['Option 1', 'Option 2']);
  });

  it('projects Vy template suggestions to proposals and batch-drafts with clamping and dismissal support', () => {
    const suggested: SignTemplateSuggestedField[] = [
      {
        fieldKey: 'full_name',
        fieldType: 'text',
        pageNumber: 1,
        xNorm: 0.1,
        yNorm: 0.2,
        wNorm: 0.35,
        hNorm: 0.05,
        label: 'Họ và tên',
        required: true,
        confidence: 0.92,
        proposedByAi: true,
      },
      {
        fieldKey: 'sig_a',
        fieldType: 'signature',
        pageNumber: 9,
        xNorm: 0.5,
        yNorm: 0.8,
        wNorm: 0.3,
        hNorm: 0.1,
        label: 'Chữ ký',
        required: true,
        confidence: 0.95,
        proposedByAi: true,
      },
    ];
    const proposals = toStudioProposalsFromVyTemplateFields({
      templateId: 'tpl-1',
      suggested,
      dismissedIds: new Set(['vy-tpl-tpl-1-full_name-0']),
      targetRoleId: 'role-1',
      pageCount: 3,
    });
    expect(proposals).toHaveLength(1);
    expect(proposals[0]?.pageNumber).toBe(3);
    expect(proposals[0]?.signerId).toBe('role-1');

    let seq = 0;
    const drafted = buildTemplateFieldsFromVySuggestions({
      suggested,
      roleId: 'role-1',
      docIndex: 1,
      pageCount: 3,
      existingAll: [makeField({ fieldKey: 'full_name' })],
      defaultChoiceOptions: ['A', 'B'],
      nextLocalId: () => `vy-${String(++seq)}`,
    });
    expect(drafted).toHaveLength(2);
    expect(drafted[0]?.fieldKey).not.toBe('full_name');
    expect(drafted[1]?.pageNumber).toBe(3);
  });

  it('clears initials per docIndex, computes initial coverage, and builds quick-role save payloads', () => {
    const fields = [
      makeField({ localId: 'i1', docIndex: 1, fieldType: 'initials', pageNumber: 1 }),
      makeField({ localId: 'i2', docIndex: 2, fieldType: 'initials', pageNumber: 1 }),
      makeField({ localId: 's1', docIndex: 1, fieldType: 'signature', pageNumber: 3 }),
    ];
    const cov = computeTemplateInitialCoverage({
      fieldsOnDoc: fields.filter((f) => f.docIndex === 1),
      activeRoleId: 'role-1',
      pageCount: 3,
      scope: 'preceding',
    });
    expect(cov.coveredPages).toBe(1);
    expect(cov.targetPages).toBe(2);

    const cleared = clearTemplateDocInitials(fields, 1);
    expect(cleared.removedCount).toBe(1);
    expect(cleared.remaining.map((f) => f.localId)).toEqual(['i2', 's1']);

    expect(nextTemplateQuickRoleKey([{ roleKey: 'r1' }, { roleKey: 'r2' }])).toBe('r3');
    const payload = buildQuickRolesSavePayload([
      {
        localId: 'l1',
        id: 'role-1',
        roleKey: 'r1',
        signerRole: 'cc',
        roleLabel: '  Kế toán  ',
        routingOrder: 1,
        deliveryMode: 'email',
        requireEmailOtp: true,
        fixedUserId: 'user-1',
      },
    ]);
    expect(payload[0]?.roleLabel).toBe('Kế toán');
    expect(payload[0]?.requireEmailOtp).toBe(false);
    expect(payload[0]?.fixedUserId).toBeNull();
  });

  it('keeps vi.ts and en.ts sign.templateStudio keys in exact parity without em/en dashes', () => {
    const viKeys = Object.keys(viCatalog.sign.templateStudio).sort();
    const enKeys = Object.keys(en.sign.templateStudio).sort();
    expect(viKeys).toEqual(enKeys);
    for (const key of viKeys) {
      const viVal = (viCatalog.sign.templateStudio as Record<string, string>)[key] ?? '';
      const enVal = (en.sign.templateStudio as Record<string, string>)[key] ?? '';
      expect(viVal.trim().length).toBeGreaterThan(0);
      expect(enVal.trim().length).toBeGreaterThan(0);
      expect(viVal).not.toMatch(/[\u2013\u2014]/);
      expect(enVal).not.toMatch(/[\u2013\u2014]/);
    }
  });
});

describe('SignTemplateStudioAdapter SSR (#8933)', () => {
  it('renders full-screen 3-pane dialog with h2 (no h1), role switcher, 2-col tiles, right thumbnails, and Vy button in VI and EN', () => {
    const roles = [
      makeRole({ id: 'role-1', roleKey: 'r1', roleLabel: 'Khách hàng' }),
      makeRole({ id: 'role-2', roleKey: 'r2', roleLabel: 'Nhà cung cấp', routingOrder: 2 }),
    ];
    const docs = [makeDoc({ docIndex: 1 }), makeDoc({ id: 'doc-2', docIndex: 2, title: 'Phụ lục' })];
    const fields = [makeField({ localId: 'tf-1', signerId: 'role-1', pageNumber: 1 })];

    for (const locale of ['vi', 'en'] as const) {
      aiState.status = locale === 'vi' ? 'ready' : 'off';
      const html = renderWithIntl(
        locale,
        <SignTemplateStudioAdapter
          open
          onClose={() => {}}
          orgKey="demo"
          templateId="tpl-1"
          templateTitle="Hợp đồng cung cấp dịch vụ"
          templateStatus="draft"
          inspectStatus="passed"
          routingMode="sequential"
          pdfBytes={null}
          pageNumber={1}
          pageCount={3}
          scale={1}
          onPageChange={() => {}}
          onScaleChange={() => {}}
          documents={docs}
          activeDocIndex={1}
          onSelectDocument={() => {}}
          roles={roles}
          activeRoleId="role-1"
          onSelectRole={() => {}}
          savingRoles={false}
          onSaveQuickRoles={() => {}}
          fields={fields}
          fieldsOnDoc={fields}
          selectedFieldId={null}
          onSelectField={() => {}}
          onAddField={() => {}}
          onUpdateFieldBox={() => {}}
          onCommitFieldBox={() => {}}
          onDeleteField={() => {}}
          onPatchSelectedField={() => {}}
          onAddAttachmentPack={() => {}}
          initialAllPosition="bottom-right"
          onChangeInitialAllPosition={() => {}}
          initialAllScope="preceding"
          onChangeInitialAllScope={() => {}}
          onInitialAllPrecedingPages={() => {}}
          onInitialAllSigners={() => {}}
          onClearPlacedInitials={() => {}}
          canUndo={false}
          canRedo={false}
          onUndo={() => {}}
          onRedo={() => {}}
          snappingEnabled
          onToggleSnapping={() => {}}
          onOpenPreview={() => {}}
          canPreview
          fieldsDirty
          savingFields={false}
          onSaveFields={() => {}}
          onPrimaryAction={() => {}}
          canPrimaryAction
          primaryActionLoading={false}
          onVySuggestFields={() => {}}
          vySuggestingFields={false}
        />,
      );

      expect(html).toContain('role="dialog"');
      expect(html).toContain('aria-modal="true"');
      expect(html).toContain('<h2');
      expect(html).not.toContain('<h1');
      expect(html).toContain('data-testid="studio-recipient-pill-role-1"');
      expect(html).toContain('data-testid="palette-add-signature"');
      expect(html).toContain('data-testid="palette-add-initials"');
      expect(html).toContain('data-testid="palette-add-date"');
      expect(html).toContain('data-testid="palette-add-text"');
      expect(html).toContain('data-testid="studio-thumbnails-rail"');
      expect(html).toContain('data-testid="studio-doc-switcher"');
      expect(html).toContain('data-testid="studio-preview-btn"');
      expect(html).toContain('data-testid="studio-template-save-fields-btn"');
      expect(html).toContain('data-testid="studio-template-primary-btn"');
      expect(html).toContain('data-testid="studio-vy-suggest-btn"');
    }
    aiState.status = 'ready';
  });

  it('passes inspection-based sendDisabledReason for draft templates until inspection passes (#13314)', () => {
    const roles = [makeRole({ id: 'role-1', roleKey: 'r1', roleLabel: 'Khách hàng' })];
    const docs = [makeDoc({ docIndex: 1 })];
    const baseProps = {
      open: true,
      onClose: () => {},
      orgKey: 'demo',
      templateId: 'tpl-1',
      templateTitle: 'Hợp đồng dịch vụ',
      routingMode: 'sequential' as const,
      pdfBytes: null,
      pageNumber: 1,
      pageCount: 2,
      scale: 1,
      onPageChange: () => {},
      onScaleChange: () => {},
      documents: docs,
      activeDocIndex: 1,
      onSelectDocument: () => {},
      roles,
      activeRoleId: 'role-1',
      onSelectRole: () => {},
      savingRoles: false,
      onSaveQuickRoles: () => {},
      fields: [],
      fieldsOnDoc: [],
      selectedFieldId: null,
      onSelectField: () => {},
      onAddField: () => {},
      onUpdateFieldBox: () => {},
      onCommitFieldBox: () => {},
      onDeleteField: () => {},
      onPatchSelectedField: () => {},
      onAddAttachmentPack: () => {},
      initialAllPosition: 'bottom-right' as const,
      onChangeInitialAllPosition: () => {},
      initialAllScope: 'preceding' as const,
      onChangeInitialAllScope: () => {},
      onInitialAllPrecedingPages: () => {},
      onInitialAllSigners: () => {},
      onClearPlacedInitials: () => {},
      canUndo: false,
      canRedo: false,
      onUndo: () => {},
      onRedo: () => {},
      snappingEnabled: true,
      onToggleSnapping: () => {},
      onOpenPreview: () => {},
      canPreview: true,
      fieldsDirty: false,
      savingFields: false,
      onSaveFields: () => {},
      onPrimaryAction: () => {},
      canPrimaryAction: true,
      primaryActionLoading: false,
    };

    const pendingHtml = renderWithIntl(
      'vi',
      <SignTemplateStudioAdapter {...baseProps} templateStatus="draft" inspectStatus="pending" />,
    );
    expect(pendingHtml).toContain('data-testid="studio-send-disabled-hint-btn"');
    expect(pendingHtml).toContain(viCatalog.sign.sendConfirm.readyHints.NOT_INSPECTED);
    expect(pendingHtml).not.toContain(viCatalog.sign.prepareStudio.sendDisabledDefault);
    expect(pendingHtml).toContain('aria-label="Lý do nút Kích hoạt mẫu chưa khả dụng"');
    expect(pendingHtml).not.toContain('Gửi ký');

    const loadingHtml = renderWithIntl(
      'vi',
      <SignTemplateStudioAdapter
        {...baseProps}
        templateStatus="draft"
        inspectStatus="passed"
        canPrimaryAction={false}
        primaryActionLoading
      />,
    );
    expect(loadingHtml).not.toContain('data-testid="studio-send-disabled-hint-btn"');
    expect(loadingHtml).not.toContain(viCatalog.sign.prepareStudio.sendDisabledDefault);

    const failedHtml = renderWithIntl(
      'en',
      <SignTemplateStudioAdapter {...baseProps} templateStatus="draft" inspectStatus="failed" />,
    );
    expect(failedHtml).toContain('data-testid="studio-send-disabled-hint-btn"');
    expect(failedHtml).toContain(en.sign.sendConfirm.readyHints.INSPECT_FAILED);
    expect(failedHtml).not.toContain(en.sign.prepareStudio.sendDisabledDefault);
    expect(failedHtml).toContain('aria-label="Why Activate template is disabled"');
    expect(failedHtml).not.toContain('Why Send is disabled');

    const passedHtml = renderWithIntl(
      'vi',
      <SignTemplateStudioAdapter {...baseProps} templateStatus="draft" inspectStatus="passed" />,
    );
    expect(passedHtml).not.toContain('data-testid="studio-send-disabled-hint-btn"');

    const activeHtml = renderWithIntl(
      'vi',
      <SignTemplateStudioAdapter {...baseProps} templateStatus="active" inspectStatus="pending" />,
    );
    expect(activeHtml).not.toContain('data-testid="studio-send-disabled-hint-btn"');
  });
});
