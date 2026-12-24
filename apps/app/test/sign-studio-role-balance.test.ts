// SPDX-License-Identifier: AGPL-3.0-only
// Unit, SSR (VI/EN), AI-off parity, and mounted DOM interaction tests for eSign Wave 42E (Slice 131, #12409):
// Prepare Studio Role Color Legend & Per-Signer Field Balance Bar.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, useState, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi as vitest } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viCatalog } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import type { SignEnvelopeDocumentSummary, SignSignerRecord } from '../src/lib/sign-api.ts';
import type { DraftFieldPlacement } from '../src/lib/sign-fields.ts';
import {
  compareStudioFieldsForJump,
  computeStudioRoleBalance,
  isRequiredSignerInputField,
  isSignatureBoxFieldType,
  normalizeStudioSignerRole,
  type StudioRoleBalanceEntry,
  type StudioRoleBalanceFieldInput,
  type StudioRoleBalanceSignerInput,
} from '../src/features/sign/studio-role-balance.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const aiState = vitest.hoisted(() => ({
  status: 'off' as 'ready' | 'off' | 'budgetStop',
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

const pdfLoader = vitest.hoisted(() => ({
  loadPdfDocument: vitest.fn((_bytes: Uint8Array) => new Promise(() => {})),
}));

vitest.mock('../src/lib/sign-pdf.ts', () => ({
  loadPdfDocument: (bytes: Uint8Array) => pdfLoader.loadPdfDocument(bytes),
  PDF_UNSUPPORTED_IMAGE_DECODER_ERROR: 'PDF_UNSUPPORTED_IMAGE_DECODER_ERROR',
}));

import { SignStudioRoleBalanceBar } from '../src/components/sign/SignStudioRoleBalanceBar.tsx';
import { SignPrepareStudio } from '../src/components/sign/sign-prepare-studio.tsx';

function makeSignerRecord(
  overrides: Partial<SignSignerRecord> & Pick<SignSignerRecord, 'id' | 'name' | 'signerRole'>,
): SignSignerRecord {
  return {
    email: `${overrides.id}@example.com`,
    phone: null,
    routingOrder: 1,
    status: 'pending',
    deliveryMode: 'link',
    requireEmailOtp: false,
    tokenLastRemindedAt: null,
    viewedAt: null,
    signedAt: null,
    declinedAt: null,
    declineReason: null,
    otpVerifiedAt: null,
    signatureKind: null,
    consentAcceptedAt: null,
    autoReminderCount: 0,
    lastAutoRemindedAt: null,
    userId: null,
    roleLabel: null,
    hasPasscode: false,
    passcodeHint: null,
    createdAt: '2026-12-24T00:00:00Z',
    updatedAt: '2026-12-24T00:00:00Z',
    ...overrides,
  };
}

function makeField(overrides: Partial<DraftFieldPlacement> = {}): DraftFieldPlacement {
  return {
    localId: 'f-1',
    documentId: 'doc-1',
    docIndex: 1,
    signerId: 's-1',
    fieldType: 'signature',
    pageNumber: 1,
    xNorm: 0.12,
    yNorm: 0.25,
    wNorm: 0.24,
    hNorm: 0.08,
    label: null,
    required: true,
    proposedByAi: false,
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
    createElement(
      QueryClientProvider,
      { client: qc },
      createElement(IntlProvider, {
        locale,
        messages: catalog(locale),
        timeZone: 'Asia/Ho_Chi_Minh',
        children: node,
      }),
    ),
  );
}

function byTestId(container: FakeDomNode, testId: string): FakeDomNode | null {
  return container.querySelector(`[data-testid="${testId}"]`);
}

function activeEl(): unknown {
  return (globalThis.document as unknown as { activeElement: unknown }).activeElement;
}

async function clickNode(node: FakeDomNode | null): Promise<void> {
  expect(node).not.toBeNull();
  await act(async () => {
    node?.focus();
    node?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
  });
}

describe('studio-role-balance helper (#12409)', () => {
  it('computes per-recipient color index, counts, and zero-field warnings strictly for signer roles', () => {
    const signers: StudioRoleBalanceSignerInput[] = [
      { id: 's1', name: 'Nguyễn Minh', signerRole: 'signer', routingOrder: 1 },
      { id: 's2', name: 'Trần Lan', signerRole: 'signer', routingOrder: 2 },
      { id: 'a1', name: 'Giám đốc duyệt', signerRole: 'approver', routingOrder: 3 },
      { id: 'c1', name: 'Kế toán CC', signerRole: 'cc', routingOrder: 4 },
    ];
    const fields: StudioRoleBalanceFieldInput[] = [
      { localId: 'f2', signerId: 's1', fieldType: 'date', pageNumber: 2, xNorm: 0.4, yNorm: 0.5, required: true },
      { localId: 'f1', signerId: 's1', fieldType: 'signature', pageNumber: 1, xNorm: 0.2, yNorm: 0.7, required: true },
      { localId: 'f0', signerId: 's1', fieldType: 'text', pageNumber: 1, xNorm: 0.1, yNorm: 0.2, required: false },
    ];

    const summary = computeStudioRoleBalance({ signers, fields });

    expect(summary.entries).toHaveLength(4);
    expect(summary.assignableEntries.map((e) => e.signerId)).toEqual(['s1', 's2', 'a1']);
    expect(summary.ccEntries.map((e) => e.signerId)).toEqual(['c1']);
    expect(summary.warningSignerIds).toEqual(['s2']);
    expect(summary.warningCount).toBe(1);
    expect(summary.totalPlacedFields).toBe(3);
    expect(summary.allSignersCovered).toBe(false);

    // Signer 1: covered, colorIndex 0, first field sorted by page -> yNorm -> xNorm
    expect(summary.entries[0]).toMatchObject({
      signerId: 's1',
      signerRole: 'signer',
      colorIndex: 0,
      canReceiveFields: true,
      totalFields: 3,
      requiredFields: 2,
      signatureFields: 1,
      hasZeroFieldWarning: false,
      firstFieldId: 'f0',
      firstFieldPage: 1,
    });

    // Signer 2: 0 fields -> warning flag true
    expect(summary.entries[1]).toMatchObject({
      signerId: 's2',
      signerRole: 'signer',
      colorIndex: 1,
      canReceiveFields: true,
      totalFields: 0,
      requiredFields: 0,
      signatureFields: 0,
      hasZeroFieldWarning: true,
      firstFieldId: null,
      firstFieldPage: null,
    });

    // Approver: 0 fields is legitimate -> NEVER false-warns
    expect(summary.entries[2]).toMatchObject({
      signerId: 'a1',
      signerRole: 'approver',
      colorIndex: 2,
      canReceiveFields: true,
      totalFields: 0,
      requiredFields: 0,
      hasZeroFieldWarning: false,
      firstFieldId: null,
      firstFieldPage: null,
    });

    // CC: 0 fields is legitimate -> NEVER false-warns and cannot receive fields
    expect(summary.entries[3]).toMatchObject({
      signerId: 'c1',
      signerRole: 'cc',
      colorIndex: 3,
      canReceiveFields: false,
      totalFields: 0,
      requiredFields: 0,
      hasZeroFieldWarning: false,
      firstFieldId: null,
      firstFieldPage: null,
    });
  });

  it('aligns zero-field warning with checkSendReadiness (warns on date/text/formula-only signers, accepts optional signature or stamp)', () => {
    const signers: StudioRoleBalanceSignerInput[] = [
      { id: 's-date', name: 'Date Only', signerRole: 'signer' },
      { id: 's-formula', name: 'Formula Only', signerRole: 'signer' },
      { id: 's-opt-sig', name: 'Optional Signature', signerRole: 'signer' },
      { id: 's-stamp', name: 'Company Stamp', signerRole: 'signer' },
    ];
    const fields: StudioRoleBalanceFieldInput[] = [
      { localId: 'f-date', signerId: 's-date', fieldType: 'date', pageNumber: 1, required: true },
      { localId: 'f-form', signerId: 's-formula', fieldType: 'formula', pageNumber: 1, required: true },
      { localId: 'f-opt-sig', signerId: 's-opt-sig', fieldType: 'signature', pageNumber: 1, required: false },
      { localId: 'f-stamp', signerId: 's-stamp', fieldType: 'stamp', pageNumber: 1, required: true },
    ];

    const summary = computeStudioRoleBalance({ signers, fields });
    // Date-only signer has 1 required field but 0 signature/stamp fields -> warns (matches MISSING_SIGNATURE_FIELD)
    expect(summary.entries[0]?.totalFields).toBe(1);
    expect(summary.entries[0]?.requiredFields).toBe(1);
    expect(summary.entries[0]?.signatureFields).toBe(0);
    expect(summary.entries[0]?.hasZeroFieldWarning).toBe(true);

    // Formula-only signer -> warns
    expect(summary.entries[1]?.totalFields).toBe(1);
    expect(summary.entries[1]?.requiredFields).toBe(0);
    expect(summary.entries[1]?.signatureFields).toBe(0);
    expect(summary.entries[1]?.hasZeroFieldWarning).toBe(true);

    // Optional signature field satisfies checkSendReadiness -> does NOT false-warn
    expect(summary.entries[2]?.totalFields).toBe(1);
    expect(summary.entries[2]?.requiredFields).toBe(0);
    expect(summary.entries[2]?.signatureFields).toBe(1);
    expect(summary.entries[2]?.hasZeroFieldWarning).toBe(false);

    // Stamp field satisfies checkSendReadiness -> does NOT warn
    expect(summary.entries[3]?.totalFields).toBe(1);
    expect(summary.entries[3]?.requiredFields).toBe(1);
    expect(summary.entries[3]?.signatureFields).toBe(1);
    expect(summary.entries[3]?.hasZeroFieldWarning).toBe(false);

    expect(summary.warningSignerIds).toEqual(['s-date', 's-formula']);
  });

  it('prefers activeDocFields for jump target while preserving envelope-wide counts and falling back across packet docs', () => {
    const signers: StudioRoleBalanceSignerInput[] = [
      { id: 's1', name: 'Bên A', signerRole: 'signer' },
      { id: 's2', name: 'Bên B', signerRole: 'signer' },
    ];
    const doc1Fields: StudioRoleBalanceFieldInput[] = [
      { localId: 'd1-s1', signerId: 's1', fieldType: 'signature', pageNumber: 2, documentId: 'doc-1', docIndex: 1, yNorm: 0.4 },
    ];
    const doc2Fields: StudioRoleBalanceFieldInput[] = [
      { localId: 'd2-s1', signerId: 's1', fieldType: 'initials', pageNumber: 1, documentId: 'doc-2', docIndex: 2, yNorm: 0.8 },
      { localId: 'd2-s2', signerId: 's2', fieldType: 'signature', pageNumber: 3, documentId: 'doc-2', docIndex: 2, yNorm: 0.6 },
    ];
    const allFields = [...doc1Fields, ...doc2Fields];

    // Viewing Document 1: s1 jumps to d1-s1 (on active doc), s2 falls back to d2-s2 (on doc 2)
    const onDoc1 = computeStudioRoleBalance({
      signers,
      fields: allFields,
      activeDocFields: doc1Fields,
    });
    expect(onDoc1.allSignersCovered).toBe(true);
    expect(onDoc1.entries[0]).toMatchObject({
      totalFields: 2,
      firstFieldId: 'd1-s1',
      firstFieldPage: 2,
      firstFieldDocumentId: 'doc-1',
      firstFieldDocIndex: 1,
      firstFieldOnActiveDoc: true,
    });
    expect(onDoc1.entries[1]).toMatchObject({
      totalFields: 1,
      firstFieldId: 'd2-s2',
      firstFieldPage: 3,
      firstFieldDocumentId: 'doc-2',
      firstFieldDocIndex: 2,
      firstFieldOnActiveDoc: false,
    });
  });

  it('handles empty signers, blank names, orphan fields, and deterministic reading-order sorting', () => {
    expect(computeStudioRoleBalance({ signers: [], fields: [] })).toEqual({
      entries: [],
      assignableEntries: [],
      ccEntries: [],
      warningSignerIds: [],
      warningCount: 0,
      totalPlacedFields: 0,
      allSignersCovered: true,
    });

    expect(normalizeStudioSignerRole('approver')).toBe('approver');
    expect(normalizeStudioSignerRole('cc')).toBe('cc');
    expect(normalizeStudioSignerRole('signer')).toBe('signer');
    expect(normalizeStudioSignerRole('unknown')).toBe('signer');
    expect(isSignatureBoxFieldType('signature')).toBe(true);
    expect(isSignatureBoxFieldType('stamp')).toBe(true);
    expect(isSignatureBoxFieldType('text')).toBe(false);
    expect(isRequiredSignerInputField({ fieldType: 'formula', required: true })).toBe(false);
    expect(isRequiredSignerInputField({ fieldType: 'text', required: false })).toBe(false);
    expect(isRequiredSignerInputField({ fieldType: 'text', required: true })).toBe(true);

    const a: StudioRoleBalanceFieldInput = { localId: 'b', signerId: 's1', fieldType: 'text', pageNumber: 1, xNorm: 0.5, yNorm: 0.2 };
    const b: StudioRoleBalanceFieldInput = { localId: 'a', signerId: 's1', fieldType: 'text', pageNumber: 1, xNorm: 0.1, yNorm: 0.2 };
    expect(compareStudioFieldsForJump(b, a)).toBeLessThan(0);

    // Multi-doc fields omitting docIndex group by documentId rather than interleaving by pageNumber
    const doc1Page2: StudioRoleBalanceFieldInput = { localId: 'f1', signerId: 's1', fieldType: 'signature', documentId: 'doc-1', pageNumber: 2 };
    const doc2Page1: StudioRoleBalanceFieldInput = { localId: 'f2', signerId: 's1', fieldType: 'signature', documentId: 'doc-2', pageNumber: 1 };
    expect(compareStudioFieldsForJump(doc1Page2, doc2Page1)).toBeLessThan(0);

    const summary = computeStudioRoleBalance({
      signers: [{ id: 's1', name: '   ', signerRole: 'signer' }],
      fields: [{ localId: 'orphan', signerId: 'deleted-signer', fieldType: 'signature', pageNumber: 1 }],
    });
    expect(summary.entries[0]?.name).toBe('#1');
    expect(summary.totalPlacedFields).toBe(0);
    expect(summary.entries[0]?.hasZeroFieldWarning).toBe(true);
  });

  it('keeps vi.ts and en.ts sign.prepareStudio.roleBalance keys in 100% parity with zero em/en dashes', () => {
    const viKeys = Object.keys(viCatalog.sign.prepareStudio.roleBalance).sort();
    const enKeys = Object.keys(en.sign.prepareStudio.roleBalance).sort();
    expect(enKeys).toEqual(viKeys);
    const serialized = JSON.stringify({
      vi: viCatalog.sign.prepareStudio.roleBalance,
      en: en.sign.prepareStudio.roleBalance,
    });
    expect(serialized).not.toMatch(/[\u2013\u2014]/);
  });
});

describe('SignStudioRoleBalanceBar SSR & mounted DOM behavior (#12409)', () => {
  const domHarness = createScopedDomHarness();

  afterEach(async () => {
    aiState.status = 'off';
    pdfLoader.loadPdfDocument.mockReset();
    pdfLoader.loadPdfDocument.mockImplementation(() => new Promise(() => {}));
    vitest.clearAllMocks();
    await domHarness.teardownScopedDom();
  });

  it('SSR renders multi-party bar in VI and EN with AI off, >=44px touch targets, color dots, and no false warnings on approver/cc', () => {
    aiState.status = 'off';
    const signers: StudioRoleBalanceSignerInput[] = [
      { id: 's1', name: 'Nguyễn Minh', signerRole: 'signer', routingOrder: 1 },
      { id: 's2', name: 'Trần Lan', signerRole: 'signer', routingOrder: 2 },
      { id: 'a1', name: 'Phòng Pháp chế', signerRole: 'approver', routingOrder: 3 },
      { id: 'c1', name: 'Lưu hồ sơ', signerRole: 'cc', routingOrder: 4 },
    ];
    const fields: StudioRoleBalanceFieldInput[] = [
      { localId: 'f1', signerId: 's1', fieldType: 'signature', pageNumber: 1, required: true },
    ];

    for (const locale of ['vi', 'en'] as const) {
      const html = renderWithIntl(
        locale,
        createElement(SignStudioRoleBalanceBar, {
          signers,
          fields,
          activeSignerId: 's1',
          onSelectRole: () => {},
        }),
      );
      expect(html).toContain('data-testid="studio-role-balance-bar"');
      expect(html).toContain('role="toolbar"');
      expect(html).toContain('min-h-11');
      expect(html).toContain('data-testid="role-balance-dot-s1"');
      expect(html).toContain('data-testid="role-balance-dot-s2"');
      expect(html).toContain('data-testid="role-balance-dot-a1"');
      expect(html).toContain('data-testid="role-balance-dot-c1"');
      // Warning badge ONLY on s2 (signer with 0 fields)
      expect(html).toContain('data-testid="role-balance-warning-s2"');
      expect(html).not.toContain('data-testid="role-balance-warning-s1"');
      expect(html).not.toContain('data-testid="role-balance-warning-a1"');
      expect(html).not.toContain('data-testid="role-balance-warning-c1"');
      expect(html).toContain('data-testid="role-balance-cc-c1"');
      expect(html).not.toMatch(/[\u2013\u2014]/);
    }
  });

  it('switches active role, jumps to first field across pages, scrolls/focuses canvas field, and supports keyboard toolbar arrows', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const signers: SignSignerRecord[] = [
      makeSignerRecord({ id: 's1', name: 'Bên A', signerRole: 'signer', routingOrder: 1 }),
      makeSignerRecord({ id: 's2', name: 'Bên B', signerRole: 'signer', routingOrder: 2 }),
      makeSignerRecord({ id: 'a1', name: 'Duyệt nội bộ', signerRole: 'approver', routingOrder: 3 }),
      makeSignerRecord({ id: 'c1', name: 'Kế toán CC', signerRole: 'cc', routingOrder: 4 }),
    ];
    const placedFields: DraftFieldPlacement[] = [
      makeField({ localId: 'f-s1-p1', signerId: 's1', pageNumber: 1, fieldType: 'signature', yNorm: 0.7 }),
      makeField({ localId: 'f-s2-p2-bottom', signerId: 's2', pageNumber: 2, fieldType: 'date', yNorm: 0.8 }),
      makeField({ localId: 'f-s2-p2-top', signerId: 's2', pageNumber: 2, fieldType: 'signature', yNorm: 0.2 }),
    ];
    const scrollIntoViewMock = vitest.fn();

    function Host() {
      const [activeSignerId, setActiveSignerId] = useState<string | null>('s1');
      const [pageNumber, setPageNumber] = useState(1);
      const [selectedFieldId, setSelectedFieldId] = useState<string | null>(null);

      return createElement(SignPrepareStudio, {
        open: true,
        onClose: () => {},
        orgKey: 'org-role-balance',
        envelopeTitle: 'Hợp đồng cung cấp dịch vụ',
        pdfBytes: null,
        pageNumber,
        pageCount: 2,
        scale: 1,
        onPageChange: setPageNumber,
        onScaleChange: () => {},
        documents: [],
        activeDocKey: 'doc-1',
        onSelectDocument: () => {},
        signers,
        activeSignerId,
        onSelectSigner: setActiveSignerId,
        fields: placedFields,
        fieldsOnDoc: placedFields,
        proposals: [],
        selectedFieldId,
        onSelectField: setSelectedFieldId,
        onAddField: () => {},
        onUpdateFieldBox: () => {},
        onDeleteField: () => {},
        onApplyProposal: () => {},
        onDismissProposal: () => {},
        onAddAttachmentPack: () => {},
        initialAllPosition: 'bottom-right',
        onChangeInitialAllPosition: () => {},
        initialAllScope: 'preceding',
        onChangeInitialAllScope: () => {},
        onInitialAllPrecedingPages: () => {},
        signingSignersCount: 2,
        onInitialAllSigners: () => {},
        initialCoverage: { coveredPages: 0, targetPages: 1 },
        docInitialsCount: 0,
        onClearPlacedInitials: () => {},
        canUndo: false,
        canRedo: false,
        onUndo: () => {},
        onRedo: () => {},
        snappingEnabled: true,
        onToggleSnapping: () => {},
        fieldsDirty: false,
        savingFields: false,
        onSaveDraft: () => {},
        canSend: true,
        onOpenSend: () => {},
        inspectorContent: null,
      });
    }

    const body = domHarness.installScopedDom();
    // Attach scrollIntoView mock on FakeDomNode prototype for this test to verify canvas scroll.
    const origScrollIntoView = (FakeDomNode.prototype as unknown as Record<string, unknown>).scrollIntoView;
    (FakeDomNode.prototype as unknown as Record<string, unknown>).scrollIntoView = scrollIntoViewMock;

    try {
      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      domHarness.setMountedRoot(root);

      await act(async () => {
        root.render(
          createElement(
            QueryClientProvider,
            { client: qc },
            createElement(IntlProvider, {
              locale: 'vi',
              messages: catalog('vi'),
              timeZone: 'Asia/Ho_Chi_Minh',
              children: createElement(Host),
            }),
          ),
        );
      });

      // Live region stays empty on mount, summary reports all signers covered
      const liveRegion = byTestId(container, 'studio-live-region');
      expect(liveRegion?.textContent).toBe('');
      expect(byTestId(container, 'studio-role-balance-summary')?.textContent).toContain('Đủ ô ký');

      // Initially on page 1, s1 is active, s2 is not active
      const chipS1 = byTestId(container, 'role-balance-chip-s1');
      const chipS2 = byTestId(container, 'role-balance-chip-s2');
      const chipA1 = byTestId(container, 'role-balance-chip-a1');
      expect(chipS1?.getAttribute('aria-pressed')).toBe('true');
      expect(chipS2?.getAttribute('aria-pressed')).toBe('false');
      expect(chipA1?.getAttribute('data-warning')).toBe('false');
      expect(byTestId(container, 'role-balance-cc-c1')?.getAttribute('data-warning')).toBe('false');

      // Clicking s2 switches active role, jumps to page 2, selects top-most field f-s2-p2-top, scrolls & focuses it
      await clickNode(chipS2);
      expect(chipS2?.getAttribute('aria-pressed')).toBe('true');
      const jumpedField = byTestId(container, 'placed-field-f-s2-p2-top');
      expect(jumpedField).not.toBeNull();
      expect(jumpedField?.getAttribute('data-selected')).toBe('true');
      expect(scrollIntoViewMock).toHaveBeenCalledTimes(1);
      expect(activeEl()).toBe(jumpedField);
      expect(liveRegion?.textContent).toContain('Bên B');
      expect(liveRegion?.textContent).toContain('2');

      // Clicking approver a1 (0 fields) switches active role without error or warning
      await clickNode(chipA1);
      expect(chipA1?.getAttribute('aria-pressed')).toBe('true');
      expect(liveRegion?.textContent).toContain('Duyệt nội bộ');

      // Keyboard navigation: ArrowRight wraps from last assignable chip (a1) to first (s1), skipping CC
      await act(async () => {
        chipA1?.focus();
        chipA1?.dispatchEvent({
          type: 'keydown',
          key: 'ArrowRight',
          bubbles: true,
          cancelable: true,
        });
      });
      expect(activeEl()).toBe(chipS1);

      // End jumps to last assignable chip (a1)
      await act(async () => {
        chipS1?.dispatchEvent({
          type: 'keydown',
          key: 'End',
          bubbles: true,
          cancelable: true,
        });
      });
      expect(activeEl()).toBe(chipA1);

      // Home jumps back to first assignable chip (s1)
      await act(async () => {
        chipA1?.dispatchEvent({
          type: 'keydown',
          key: 'Home',
          bubbles: true,
          cancelable: true,
        });
      });
      expect(activeEl()).toBe(chipS1);
    } finally {
      if (origScrollIntoView === undefined) {
        delete (FakeDomNode.prototype as unknown as Record<string, unknown>).scrollIntoView;
      } else {
        (FakeDomNode.prototype as unknown as Record<string, unknown>).scrollIntoView = origScrollIntoView;
      }
    }
  });

  it('invokes onSelectRole with zero-field signer entry when clicking a missing-field signer chip', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const selected: StudioRoleBalanceEntry[] = [];
    const signers: StudioRoleBalanceSignerInput[] = [
      { id: 's1', name: 'Bên A', signerRole: 'signer' },
      { id: 's2', name: 'Bên B', signerRole: 'signer' },
    ];
    const fields: StudioRoleBalanceFieldInput[] = [
      { localId: 'f1', signerId: 's1', fieldType: 'signature', pageNumber: 1, required: true },
    ];

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        createElement(
          QueryClientProvider,
          { client: qc },
          createElement(IntlProvider, {
            locale: 'en',
            messages: catalog('en'),
            timeZone: 'Asia/Ho_Chi_Minh',
            children: createElement(SignStudioRoleBalanceBar, {
              signers,
              fields,
              activeSignerId: 's1',
              onSelectRole: (entry) => selected.push(entry),
            }),
          }),
        ),
      );
    });

    const chipS2 = byTestId(container, 'role-balance-chip-s2');
    expect(chipS2?.getAttribute('data-warning')).toBe('true');
    expect(byTestId(container, 'role-balance-warning-s2')).not.toBeNull();
    await clickNode(chipS2);
    expect(selected).toHaveLength(1);
    expect(selected[0]).toMatchObject({
      signerId: 's2',
      hasZeroFieldWarning: true,
      firstFieldId: null,
      firstFieldPage: null,
    });
  });

  it('jumps cleanly across multi-doc packets when fields omit docIndex and onSelectDocument resets page to 1', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const signers: SignSignerRecord[] = [
      makeSignerRecord({ id: 's1', name: 'Bên A', signerRole: 'signer', routingOrder: 1 }),
      makeSignerRecord({ id: 's2', name: 'Bên B', signerRole: 'signer', routingOrder: 2 }),
    ];
    // Real envelope fields set documentId without docIndex
    const allFields: DraftFieldPlacement[] = [
      makeField({ localId: 'f-doc1', signerId: 's1', documentId: 'doc-1', docIndex: undefined, pageNumber: 2 }),
      makeField({ localId: 'f-doc2', signerId: 's2', documentId: 'doc-2', docIndex: undefined, pageNumber: 2 }),
    ];
    const documents: SignEnvelopeDocumentSummary[] = [
      {
        id: 'doc-1',
        docIndex: 1,
        title: 'Hợp đồng chính',
        fileId: 'file-1',
        sourceSha256: 'a'.repeat(64),
        inspectStatus: 'passed',
        inspectError: null,
        pageCount: 3,
        pageDimensions: null,
        detectedTags: [],
        sizeBytes: 1024,
        createdAt: '2026-12-24T00:00:00Z',
        updatedAt: '2026-12-24T00:00:00Z',
      },
      {
        id: 'doc-2',
        docIndex: 2,
        title: 'Phụ lục giá',
        fileId: 'file-2',
        sourceSha256: 'b'.repeat(64),
        inspectStatus: 'passed',
        inspectError: null,
        pageCount: 3,
        pageDimensions: null,
        detectedTags: [],
        sizeBytes: 1024,
        createdAt: '2026-12-24T00:00:00Z',
        updatedAt: '2026-12-24T00:00:00Z',
      },
    ];
    const scrollIntoViewMock = vitest.fn();

    function MultiDocHost() {
      const [activeDocId, setActiveDocId] = useState<string>('doc-1');
      const [activeSignerId, setActiveSignerId] = useState<string | null>('s1');
      const [pageNumber, setPageNumber] = useState(2);
      const [selectedFieldId, setSelectedFieldId] = useState<string | null>(null);
      const fieldsOnDoc = allFields.filter((f) => f.documentId === activeDocId);

      return createElement(SignPrepareStudio, {
        open: true,
        onClose: () => {},
        orgKey: 'org-multidoc',
        envelopeTitle: 'Bộ hồ sơ nhiều tài liệu',
        pdfBytes: null,
        pageNumber,
        pageCount: 3,
        scale: 1,
        onPageChange: setPageNumber,
        onScaleChange: () => {},
        documents,
        activeDocKey: activeDocId,
        onSelectDocument: (docId) => {
          // Mirrors sign-envelope-detail.tsx handleSelectDocument(docId, docIndex, 1)
          setActiveDocId(docId ?? 'doc-1');
          setPageNumber(1);
        },
        signers,
        activeSignerId,
        onSelectSigner: setActiveSignerId,
        fields: allFields,
        fieldsOnDoc,
        proposals: [],
        selectedFieldId,
        onSelectField: setSelectedFieldId,
        onAddField: () => {},
        onUpdateFieldBox: () => {},
        onDeleteField: () => {},
        onApplyProposal: () => {},
        onDismissProposal: () => {},
        onAddAttachmentPack: () => {},
        initialAllPosition: 'bottom-right',
        onChangeInitialAllPosition: () => {},
        initialAllScope: 'preceding',
        onChangeInitialAllScope: () => {},
        onInitialAllPrecedingPages: () => {},
        signingSignersCount: 2,
        onInitialAllSigners: () => {},
        initialCoverage: { coveredPages: 0, targetPages: 2 },
        docInitialsCount: 0,
        onClearPlacedInitials: () => {},
        canUndo: false,
        canRedo: false,
        onUndo: () => {},
        onRedo: () => {},
        snappingEnabled: true,
        onToggleSnapping: () => {},
        fieldsDirty: false,
        savingFields: false,
        onSaveDraft: () => {},
        canSend: true,
        onOpenSend: () => {},
        inspectorContent: null,
      });
    }

    const body = domHarness.installScopedDom();
    const origScrollIntoView = (FakeDomNode.prototype as unknown as Record<string, unknown>).scrollIntoView;
    (FakeDomNode.prototype as unknown as Record<string, unknown>).scrollIntoView = scrollIntoViewMock;

    try {
      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      domHarness.setMountedRoot(root);

      await act(async () => {
        root.render(
          createElement(
            QueryClientProvider,
            { client: qc },
            createElement(IntlProvider, {
              locale: 'vi',
              messages: catalog('vi'),
              timeZone: 'Asia/Ho_Chi_Minh',
              children: createElement(MultiDocHost),
            }),
          ),
        );
      });

      // Start on doc-1 page 2 -> click s2 whose first field is on doc-2 page 2
      const chipS2 = byTestId(container, 'role-balance-chip-s2');
      await clickNode(chipS2);

      // Must switch to doc-2 AND land on page 2 (not reset to page 1), selecting & focusing f-doc2
      const jumpedField = byTestId(container, 'placed-field-f-doc2');
      expect(jumpedField).not.toBeNull();
      expect(jumpedField?.getAttribute('data-selected')).toBe('true');
      expect(jumpedField?.getAttribute('data-field-page')).toBe('2');
      expect(scrollIntoViewMock).toHaveBeenCalledTimes(1);
      expect(activeEl()).toBe(jumpedField);
    } finally {
      if (origScrollIntoView === undefined) {
        delete (FakeDomNode.prototype as unknown as Record<string, unknown>).scrollIntoView;
      } else {
        (FakeDomNode.prototype as unknown as Record<string, unknown>).scrollIntoView = origScrollIntoView;
      }
    }
  });

  it('retries scroll and focus once a newly loaded multi-doc PDF renders a higher page number than the previous doc', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const doc1Bytes = new Uint8Array([1, 2, 3]);
    const doc2Bytes = new Uint8Array([4, 5, 6]);

    let resolveDoc2Load!: (handle: unknown) => void;
    pdfLoader.loadPdfDocument.mockImplementation((bytes: Uint8Array) => {
      if (bytes === doc1Bytes) {
        return Promise.resolve({
          pageCount: 1,
          getPageSize: async () => ({ width: 595, height: 842 }),
          renderPage: async () => ({ width: 595, height: 842 }),
          destroy: async () => {},
        });
      }
      return new Promise((resolve) => {
        resolveDoc2Load = resolve;
      });
    });

    const signers: SignSignerRecord[] = [
      makeSignerRecord({ id: 's1', name: 'Bên A', signerRole: 'signer', routingOrder: 1 }),
      makeSignerRecord({ id: 's2', name: 'Bên B', signerRole: 'signer', routingOrder: 2 }),
    ];
    const allFields: DraftFieldPlacement[] = [
      makeField({ localId: 'f-doc1-p1', signerId: 's1', documentId: 'doc-1', docIndex: undefined, pageNumber: 1 }),
      makeField({ localId: 'f-doc2-p3', signerId: 's2', documentId: 'doc-2', docIndex: undefined, pageNumber: 3 }),
    ];
    const documents: SignEnvelopeDocumentSummary[] = [
      {
        id: 'doc-1',
        docIndex: 1,
        title: 'Tờ bìa (1 trang)',
        fileId: 'file-1',
        sourceSha256: 'c'.repeat(64),
        inspectStatus: 'passed',
        inspectError: null,
        pageCount: 1,
        pageDimensions: null,
        detectedTags: [],
        sizeBytes: 1024,
        createdAt: '2026-12-24T00:00:00Z',
        updatedAt: '2026-12-24T00:00:00Z',
      },
      {
        id: 'doc-2',
        docIndex: 2,
        title: 'Hợp đồng chính (3 trang)',
        fileId: 'file-2',
        sourceSha256: 'd'.repeat(64),
        inspectStatus: 'passed',
        inspectError: null,
        pageCount: 3,
        pageDimensions: null,
        detectedTags: [],
        sizeBytes: 2048,
        createdAt: '2026-12-24T00:00:00Z',
        updatedAt: '2026-12-24T00:00:00Z',
      },
    ];
    const scrollIntoViewMock = vitest.fn();

    let deliverDoc2Bytes!: () => void;

    function AsyncPdfMultiDocHost() {
      const [activeDocId, setActiveDocId] = useState<string>('doc-1');
      const [loadedBytes, setLoadedBytes] = useState<Uint8Array>(doc1Bytes);
      const [activeSignerId, setActiveSignerId] = useState<string | null>('s1');
      const [pageNumber, setPageNumber] = useState(1);
      const [selectedFieldId, setSelectedFieldId] = useState<string | null>(null);
      const activeDoc = documents.find((d) => d.id === activeDocId) ?? documents[0]!;
      const fieldsOnDoc = allFields.filter((f) => f.documentId === activeDocId);
      deliverDoc2Bytes = () => setLoadedBytes(doc2Bytes);

      return createElement(SignPrepareStudio, {
        open: true,
        onClose: () => {},
        orgKey: 'org-multidoc-async',
        envelopeTitle: 'Bộ hồ sơ có PDF nhiều trang',
        pdfBytes: loadedBytes,
        pageNumber,
        pageCount: activeDoc.pageCount ?? 1,
        scale: 1,
        onPageChange: setPageNumber,
        onScaleChange: () => {},
        documents,
        activeDocKey: activeDocId,
        onSelectDocument: (docId) => {
          setActiveDocId(docId ?? 'doc-1');
          setPageNumber(1);
        },
        signers,
        activeSignerId,
        onSelectSigner: setActiveSignerId,
        fields: allFields,
        fieldsOnDoc,
        proposals: [],
        selectedFieldId,
        onSelectField: setSelectedFieldId,
        onAddField: () => {},
        onUpdateFieldBox: () => {},
        onDeleteField: () => {},
        onApplyProposal: () => {},
        onDismissProposal: () => {},
        onAddAttachmentPack: () => {},
        initialAllPosition: 'bottom-right',
        onChangeInitialAllPosition: () => {},
        initialAllScope: 'preceding',
        onChangeInitialAllScope: () => {},
        onInitialAllPrecedingPages: () => {},
        signingSignersCount: 2,
        onInitialAllSigners: () => {},
        initialCoverage: { coveredPages: 0, targetPages: 2 },
        docInitialsCount: 0,
        onClearPlacedInitials: () => {},
        canUndo: false,
        canRedo: false,
        onUndo: () => {},
        onRedo: () => {},
        snappingEnabled: true,
        onToggleSnapping: () => {},
        fieldsDirty: false,
        savingFields: false,
        onSaveDraft: () => {},
        canSend: true,
        onOpenSend: () => {},
        inspectorContent: null,
      });
    }

    const body = domHarness.installScopedDom();
    const origScrollIntoView = (FakeDomNode.prototype as unknown as Record<string, unknown>).scrollIntoView;
    (FakeDomNode.prototype as unknown as Record<string, unknown>).scrollIntoView = scrollIntoViewMock;

    try {
      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      domHarness.setMountedRoot(root);

      await act(async () => {
        root.render(
          createElement(
            QueryClientProvider,
            { client: qc },
            createElement(IntlProvider, {
              locale: 'vi',
              messages: catalog('vi'),
              timeZone: 'Asia/Ho_Chi_Minh',
              children: createElement(AsyncPdfMultiDocHost),
            }),
          ),
        );
      });

      // Wait for doc-1 (1 page) to finish rendering
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      // Click s2 whose field is on doc-2 page 3 while doc-1 (1 page) is still the loaded PDF
      const chipS2 = byTestId(container, 'role-balance-chip-s2');
      await clickNode(chipS2);
      // PdfCanvasViewer clamps safePage to doc-1's 1 page until doc-2 PDF loads, so page-3 field is not mounted yet
      expect(byTestId(container, 'placed-field-f-doc2-p3')).toBeNull();
      expect(scrollIntoViewMock).toHaveBeenCalledTimes(0);

      // Deliver doc-2 PDF bytes, resolve doc-2 (3 pages), and let renderPage settle
      await act(async () => {
        deliverDoc2Bytes();
      });
      await act(async () => {
        resolveDoc2Load({
          pageCount: 3,
          getPageSize: async () => ({ width: 595, height: 842 }),
          renderPage: async () => ({ width: 595, height: 842 }),
          destroy: async () => {},
        });
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      const jumpedField = byTestId(container, 'placed-field-f-doc2-p3');
      expect(jumpedField).not.toBeNull();
      expect(jumpedField?.getAttribute('data-selected')).toBe('true');
      expect(jumpedField?.getAttribute('data-field-page')).toBe('3');
      expect(scrollIntoViewMock).toHaveBeenCalledTimes(1);
      expect(activeEl()).toBe(jumpedField);
    } finally {
      if (origScrollIntoView === undefined) {
        delete (FakeDomNode.prototype as unknown as Record<string, unknown>).scrollIntoView;
      } else {
        (FakeDomNode.prototype as unknown as Record<string, unknown>).scrollIntoView = origScrollIntoView;
      }
    }
  });
});
