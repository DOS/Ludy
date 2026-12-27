// SPDX-License-Identifier: AGPL-3.0-only
// Unit, SSR (VI/EN), AI-off parity, and mounted DOM interaction tests for eSign Wave 46D (Slice 152, #12700):
// Prepare Studio Per-Signer Field Checklist & Unassigned-Signer Guard.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, useState, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi as vitest } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viCatalog } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import type { SignSignerRecord } from '../src/lib/sign-api.ts';
import type { DraftFieldPlacement } from '../src/lib/sign-fields.ts';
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

vitest.mock('../src/lib/sign-pdf.ts', () => ({
  loadPdfDocument: vitest.fn(() => new Promise(() => {})),
  PDF_UNSUPPORTED_IMAGE_DECODER_ERROR: 'PDF_UNSUPPORTED_IMAGE_DECODER_ERROR',
}));

import {
  StudioFieldChecklist,
  computeStudioFieldChecklist,
  type StudioFieldChecklistEntry,
  type StudioFieldChecklistFieldInput,
  type StudioFieldChecklistSignerInput,
} from '../src/components/sign/studio-field-checklist.tsx';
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
    createdAt: '2026-12-25T00:00:00Z',
    updatedAt: '2026-12-25T00:00:00Z',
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
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

function byTestId(container: FakeDomNode, testId: string): FakeDomNode | null {
  return container.querySelector(`[data-testid="${testId}"]`);
}

async function clickNode(node: FakeDomNode | null): Promise<void> {
  expect(node).not.toBeNull();
  await act(async () => {
    node?.focus();
    node?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
  });
}

describe('computeStudioFieldChecklist (#12700)', () => {
  it('computes signature/date/text counts per signer, flags 0-field and missing-signature signers, and skips CC', () => {
    const signers: StudioFieldChecklistSignerInput[] = [
      { id: 's1', name: 'Nguyen Minh', signerRole: 'signer', routingOrder: 1 },
      { id: 's2', name: 'Tran Lan', signerRole: 'signer', routingOrder: 2 },
      { id: 's3', name: 'Le Hoa', signerRole: 'signer', routingOrder: 3 },
      { id: 'a1', name: 'Director', signerRole: 'approver', routingOrder: 4 },
      { id: 'c1', name: 'Accounting CC', signerRole: 'cc', routingOrder: 5 },
    ];
    const fields: StudioFieldChecklistFieldInput[] = [
      { localId: 'f1', signerId: 's1', fieldType: 'signature', pageNumber: 1, xNorm: 0.1, yNorm: 0.6 },
      { localId: 'f2', signerId: 's1', fieldType: 'date', pageNumber: 1, xNorm: 0.4, yNorm: 0.6 },
      { localId: 'f3', signerId: 's1', fieldType: 'text', pageNumber: 2, xNorm: 0.1, yNorm: 0.3 },
      { localId: 'f4', signerId: 's1', fieldType: 'text', pageNumber: 2, xNorm: 0.1, yNorm: 0.4 },
      { localId: 'f5', signerId: 's2', fieldType: 'date', pageNumber: 1, xNorm: 0.5, yNorm: 0.2 },
    ];

    const summary = computeStudioFieldChecklist({ signers, fields });

    expect(summary.entries.map((e) => e.signerId)).toEqual(['s1', 's2', 's3', 'a1']);
    expect(summary.signerCount).toBe(3);
    expect(summary.readySignerCount).toBe(1);
    expect(summary.zeroFieldSignerIds).toEqual(['s3']);
    expect(summary.zeroFieldSignerCount).toBe(1);
    expect(summary.missingSignatureSignerIds).toEqual(['s2', 's3']);
    expect(summary.missingSignatureCount).toBe(2);
    expect(summary.allSignersReady).toBe(false);
    // Prioritizes 0-field signer first for unassigned guard jump
    expect(summary.firstUnassignedEntry?.signerId).toBe('s3');

    expect(summary.entries[0]).toMatchObject({
      signerId: 's1',
      totalFields: 4,
      signatureCount: 1,
      dateCount: 1,
      textCount: 2,
      hasZeroFields: false,
      missingSignature: false,
      needsAttention: false,
      firstFieldId: 'f1',
      firstFieldPage: 1,
    });
    expect(summary.entries[1]).toMatchObject({
      signerId: 's2',
      totalFields: 1,
      signatureCount: 0,
      dateCount: 1,
      textCount: 0,
      hasZeroFields: false,
      missingSignature: true,
      needsAttention: true,
      firstFieldId: 'f5',
      firstFieldPage: 1,
    });
    expect(summary.entries[2]).toMatchObject({
      signerId: 's3',
      totalFields: 0,
      signatureCount: 0,
      dateCount: 0,
      textCount: 0,
      hasZeroFields: true,
      missingSignature: true,
      needsAttention: true,
      firstFieldId: null,
      firstFieldPage: null,
    });
    // Approver with 0 fields never false-warns
    expect(summary.entries[3]).toMatchObject({
      signerId: 'a1',
      signerRole: 'approver',
      totalFields: 0,
      hasZeroFields: false,
      missingSignature: false,
      needsAttention: false,
    });
  });

  it('treats stamp fields as signature boxes and prefers activeDocFields for jump target', () => {
    const signers: StudioFieldChecklistSignerInput[] = [
      { id: 's1', name: 'Company A', signerRole: 'signer' },
    ];
    const doc1Fields: StudioFieldChecklistFieldInput[] = [
      { localId: 'd1-f1', signerId: 's1', fieldType: 'text', pageNumber: 2, documentId: 'doc-1', docIndex: 1 },
    ];
    const doc2Fields: StudioFieldChecklistFieldInput[] = [
      { localId: 'd2-f1', signerId: 's1', fieldType: 'stamp', pageNumber: 1, documentId: 'doc-2', docIndex: 2 },
    ];

    const summary = computeStudioFieldChecklist({
      signers,
      fields: [...doc1Fields, ...doc2Fields],
      activeDocFields: doc1Fields,
    });

    expect(summary.allSignersReady).toBe(true);
    expect(summary.entries[0]).toMatchObject({
      signatureCount: 1,
      textCount: 1,
      totalFields: 2,
      missingSignature: false,
      firstFieldId: 'd1-f1',
      firstFieldPage: 2,
      firstFieldOnActiveDoc: true,
    });
  });

  it('handles empty signers, CC-only signers, blank names, and orphan fields', () => {
    expect(computeStudioFieldChecklist({ signers: [], fields: [] })).toEqual({
      entries: [],
      signerCount: 0,
      readySignerCount: 0,
      zeroFieldSignerIds: [],
      zeroFieldSignerCount: 0,
      missingSignatureSignerIds: [],
      missingSignatureCount: 0,
      firstUnassignedEntry: null,
      allSignersReady: true,
    });

    const ccOnly = computeStudioFieldChecklist({
      signers: [{ id: 'c1', name: 'Observer', signerRole: 'cc' }],
      fields: [],
    });
    expect(ccOnly.entries).toHaveLength(0);
    expect(ccOnly.allSignersReady).toBe(true);

    const blankName = computeStudioFieldChecklist({
      signers: [{ id: 's1', name: '   ', signerRole: 'signer' }],
      fields: [{ localId: 'orphan', signerId: 'ghost', fieldType: 'signature', pageNumber: 1 }],
    });
    expect(blankName.entries[0]?.name).toBe('#1');
    expect(blankName.entries[0]?.hasZeroFields).toBe(true);
  });

  it('keeps vi.ts and en.ts sign.prepareStudio.fieldChecklist keys in 100% parity, <= 140 chars, zero em/en dashes', () => {
    const viObj = viCatalog.sign.prepareStudio.fieldChecklist;
    const enObj = en.sign.prepareStudio.fieldChecklist;
    expect(Object.keys(enObj).sort()).toEqual(Object.keys(viObj).sort());
    for (const [key, val] of Object.entries(viObj)) {
      expect(val.length, `vi key ${key} exceeds 140 chars`).toBeLessThanOrEqual(140);
      expect(val, `vi key ${key} contains em/en dash`).not.toMatch(/[\u2013\u2014]/);
    }
    for (const [key, val] of Object.entries(enObj)) {
      expect(val.length, `en key ${key} exceeds 140 chars`).toBeLessThanOrEqual(140);
      expect(val, `en key ${key} contains em/en dash`).not.toMatch(/[\u2013\u2014]/);
    }
  });
});

describe('StudioFieldChecklist SSR & mounted DOM behavior (#12700)', () => {
  const domHarness = createScopedDomHarness();

  afterEach(async () => {
    aiState.status = 'off';
    vitest.clearAllMocks();
    await domHarness.teardownScopedDom();
  });

  it('SSR renders collapsible checklist in VI and EN with AI off, 0-field warning, counts, and >= 44px touch targets', () => {
    aiState.status = 'off';
    const signers: StudioFieldChecklistSignerInput[] = [
      { id: 's1', name: 'Nguyen Minh', signerRole: 'signer', routingOrder: 1 },
      { id: 's2', name: 'Tran Lan', signerRole: 'signer', routingOrder: 2 },
    ];
    const fields: StudioFieldChecklistFieldInput[] = [
      { localId: 'f1', signerId: 's1', fieldType: 'signature', pageNumber: 1 },
      { localId: 'f2', signerId: 's1', fieldType: 'date', pageNumber: 1 },
      { localId: 'f3', signerId: 's1', fieldType: 'text', pageNumber: 1 },
    ];

    for (const locale of ['vi', 'en'] as const) {
      const html = renderWithIntl(
        locale,
        <StudioFieldChecklist
          signers={signers}
          fields={fields}
          activeSignerId="s1"
          onSelectSigner={() => {}}
          onQuickAddSignature={() => {}}
        />,
      );
      expect(html).toContain('data-testid="studio-field-checklist"');
      expect(html).toContain('data-testid="studio-field-checklist-guard"');
      expect(html).toContain('data-testid="studio-checklist-row-s1"');
      expect(html).toContain('data-testid="studio-checklist-row-s2"');
      expect(html).toContain('data-zero-fields="true"');
      expect(html).toContain('data-testid="studio-checklist-add-sig-s2"');
      expect(html).toContain('data-testid="studio-checklist-jump-s2"');
      expect(html).toContain('min-h-11');
    }

    // Collapses by default when all signers are covered
    const readyHtml = renderWithIntl(
      'en',
      <StudioFieldChecklist
        signers={[signers[0]!]}
        fields={fields}
        activeSignerId="s1"
        onSelectSigner={() => {}}
      />,
    );
    expect(readyHtml).toContain('aria-expanded="false"');
    expect(readyHtml).not.toContain('data-testid="studio-field-checklist-panel"');

    // Renders nothing when there are no assignable signers
    const emptyHtml = renderWithIntl(
      'en',
      <StudioFieldChecklist
        signers={[{ id: 'c1', name: 'CC only', signerRole: 'cc' }]}
        fields={[]}
        activeSignerId={null}
        onSelectSigner={() => {}}
      />,
    );
    expect(emptyHtml).toBe('');
  });

  it('toggles collapse/expand and dispatches Jump / Select Signer and Add Signature callbacks', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const selectedEntries: StudioFieldChecklistEntry[] = [];
    const quickAddedEntries: StudioFieldChecklistEntry[] = [];

    const signers: StudioFieldChecklistSignerInput[] = [
      { id: 's1', name: 'Nguyen Minh', signerRole: 'signer', routingOrder: 1 },
      { id: 's2', name: 'Tran Lan', signerRole: 'signer', routingOrder: 2 },
    ];
    const fields: StudioFieldChecklistFieldInput[] = [
      { localId: 'f1', signerId: 's1', fieldType: 'signature', pageNumber: 2 },
    ];

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={qc}>
          <IntlProvider locale="en" messages={catalog('en')} timeZone="Asia/Ho_Chi_Minh">
            <StudioFieldChecklist
              signers={signers}
              fields={fields}
              activeSignerId="s1"
              onSelectSigner={(entry) => selectedEntries.push(entry)}
              onQuickAddSignature={(entry) => quickAddedEntries.push(entry)}
            />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    const toggleBtn = byTestId(container, 'studio-field-checklist-toggle');
    expect(toggleBtn?.getAttribute('aria-expanded')).toBe('true');
    expect(byTestId(container, 'studio-field-checklist-panel')).not.toBeNull();

    // Click guard jump -> selects unassigned signer s2
    await clickNode(byTestId(container, 'studio-field-checklist-guard-jump'));
    expect(selectedEntries.map((e) => e.signerId)).toEqual(['s2']);

    // Click row Jump (P.2) on s1 -> selects s1 with firstFieldPage 2
    await clickNode(byTestId(container, 'studio-checklist-jump-s1'));
    expect(selectedEntries[1]).toMatchObject({ signerId: 's1', firstFieldPage: 2 });

    // Click Add Signature on s2 -> calls onQuickAddSignature
    await clickNode(byTestId(container, 'studio-checklist-add-sig-s2'));
    expect(quickAddedEntries.map((e) => e.signerId)).toEqual(['s2']);

    // Collapse and re-expand
    await clickNode(toggleBtn);
    expect(toggleBtn?.getAttribute('aria-expanded')).toBe('false');
    expect(byTestId(container, 'studio-field-checklist-panel')).toBeNull();

    await clickNode(toggleBtn);
    expect(toggleBtn?.getAttribute('aria-expanded')).toBe('true');
    expect(byTestId(container, 'studio-field-checklist-panel')).not.toBeNull();
  });

  it('wires cleanly into SignPrepareStudio: 1-click Add Signature switches active signer then adds signature and announces', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const addedCalls: Array<{ signerId: string | null; fieldType: string }> = [];

    const signers: SignSignerRecord[] = [
      makeSignerRecord({ id: 's1', name: 'Nguyen Minh', signerRole: 'signer', routingOrder: 1 }),
      makeSignerRecord({ id: 's2', name: 'Tran Lan', signerRole: 'signer', routingOrder: 2 }),
    ];

    function StudioHarness() {
      const [activeSignerId, setActiveSignerId] = useState<string | null>('s1');
      const [fields, setFields] = useState<DraftFieldPlacement[]>([
        makeField({ localId: 'f1', signerId: 's1', fieldType: 'signature', pageNumber: 1 }),
      ]);
      const [selectedFieldId, setSelectedFieldId] = useState<string | null>(null);

      return (
        <SignPrepareStudio
          open
          onClose={() => {}}
          orgKey="org-checklist-test"
          envelopeTitle="Service Contract"
          pdfBytes={null}
          pageNumber={1}
          pageCount={2}
          scale={1}
          onPageChange={() => {}}
          onScaleChange={() => {}}
          documents={[]}
          activeDocKey="doc-1"
          onSelectDocument={() => {}}
          signers={signers}
          activeSignerId={activeSignerId}
          onSelectSigner={setActiveSignerId}
          fields={fields}
          fieldsOnDoc={fields}
          proposals={[]}
          selectedFieldId={selectedFieldId}
          onSelectField={setSelectedFieldId}
          onAddField={(fieldType) => {
            addedCalls.push({ signerId: activeSignerId, fieldType });
            if (activeSignerId) {
              setFields((prev) => [
                ...prev,
                makeField({
                  localId: `f-${prev.length + 1}`,
                  signerId: activeSignerId,
                  fieldType,
                  pageNumber: 1,
                }),
              ]);
            }
          }}
          onUpdateFieldBox={() => {}}
          onDeleteField={() => {}}
          onApplyProposal={() => {}}
          onDismissProposal={() => {}}
          onAddAttachmentPack={() => {}}
          initialAllPosition="bottom-right"
          onChangeInitialAllPosition={() => {}}
          initialAllScope="preceding"
          onChangeInitialAllScope={() => {}}
          onInitialAllPrecedingPages={() => {}}
          signingSignersCount={2}
          onInitialAllSigners={() => {}}
          initialCoverage={{ coveredPages: 0, targetPages: 1 }}
          docInitialsCount={0}
          onClearPlacedInitials={() => {}}
          canUndo={false}
          canRedo={false}
          onUndo={() => {}}
          onRedo={() => {}}
          snappingEnabled
          onToggleSnapping={() => {}}
          fieldsDirty={false}
          savingFields={false}
          onSaveDraft={() => {}}
          canSend={false}
          onOpenSend={() => {}}
          inspectorContent={<div>Inspector</div>}
        />
      );
    }

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={qc}>
          <IntlProvider locale="en" messages={catalog('en')} timeZone="Asia/Ho_Chi_Minh">
            <StudioHarness />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    // Center checklist is removed (#13297); readiness and 1-click + Sign live on left-rail Recipient cards
    expect(byTestId(container, 'studio-field-checklist')).toBeNull();
    const pillS2 = byTestId(container, 'studio-recipient-pill-s2');
    expect(pillS2?.getAttribute('data-missing-signature')).toBe('true');

    // Click 1-click + Sign for s2 (currently s1 is active)
    await clickNode(byTestId(container, 'studio-recipient-add-sig-s2'));

    // Switched activeSignerId to s2, placed signature for s2, and restored focus to s2 recipient pill
    expect(addedCalls).toEqual([{ signerId: 's2', fieldType: 'signature' }]);
    expect(byTestId(container, 'studio-recipient-pill-s2')?.getAttribute('data-missing-signature')).toBe('false');
    expect(byTestId(container, 'studio-recipient-add-sig-s2')).toBeNull();
    expect(byTestId(container, 'studio-live-region')?.textContent).toContain('Tran Lan');
    expect((globalThis.document as unknown as { activeElement: unknown }).activeElement).toBe(
      byTestId(container, 'studio-recipient-pill-s2'),
    );
  });
});
