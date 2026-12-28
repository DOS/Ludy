// SPDX-License-Identifier: AGPL-3.0-only
// Unit, SSR (VI/EN), and i18n parity tests for eSign Slice 87 (#8763): Full-screen 3-pane Prepare Studio.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi as vitest } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viCatalog } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { SIGN_FIELD_TYPES, type DraftFieldPlacement, type NormalizedBox } from '../src/lib/sign-fields.ts';
import type { SignSignerRecord } from '../src/lib/sign-api.ts';
import {
  STUDIO_HISTORY_MAX_SNAPSHOTS,
  STUDIO_PALETTE_GROUPS,
  STUDIO_SNAP_THRESHOLD,
  canEditDraftEnvelope,
  canRedoFieldHistory,
  canUndoFieldHistory,
  commitDraggedFieldHistory,
  computeDropNormalizedCoords,
  countFieldsByPage,
  countFieldsBySigner,
  createFieldHistory,
  decodeStudioDragPayload,
  encodeStudioDragPayload,
  filterStudioPaletteGroups,
  hasStudioQueryParam,
  isEditableEventTarget,
  matchStudioHistoryShortcut,
  pushFieldHistory,
  readStudioCoachmarkDismissed,
  redoFieldHistory,
  snapFieldBoxToPeers,
  undoFieldHistory,
  writeStudioCoachmarkDismissed,
} from '../src/lib/sign-prepare-studio.ts';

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

import { PdfPageThumbnailsRail } from '../src/components/sign/pdf-page-thumbnails-rail.tsx';
import { SignFieldPalettePanel, SignPrepareStudio } from '../src/components/sign/sign-prepare-studio.tsx';

function makeField(overrides: Partial<DraftFieldPlacement> = {}): DraftFieldPlacement {
  return {
    localId: 'f-1',
    documentId: 'doc-1',
    signerId: 'signer-1',
    fieldType: 'signature',
    pageNumber: 1,
    xNorm: 0.1,
    yNorm: 0.2,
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

describe('sign-prepare-studio helpers (#8763)', () => {
  it('groups all 12 SIGN_FIELD_TYPES once with top 4 core fields at the top', () => {
    const flattened = STUDIO_PALETTE_GROUPS.flatMap((g) => g.fieldTypes);
    expect(flattened).toHaveLength(SIGN_FIELD_TYPES.length);
    expect(new Set(flattened)).toEqual(new Set(SIGN_FIELD_TYPES));
    expect(flattened.slice(0, 4)).toEqual(['signature', 'initials', 'date', 'text']);
  });

  it('filters palette groups by Vietnamese diacritic-insensitive query and field type key', () => {
    const labels: Record<string, string> = {
      signature: 'Chữ ký',
      initials: 'Ký nháy',
      date: 'Ngày ký',
      text: 'Ô chữ',
      number: 'Ô số',
      checkbox: 'Hộp kiểm',
      dropdown: 'Danh sách',
      radio: 'Chọn một',
      stamp: 'Con dấu',
      attachment: 'Đính kèm',
      formula: 'Công thức',
      pricing_table: 'Bảng giá',
    };
    const filtered = filterStudioPaletteGroups(STUDIO_PALETTE_GROUPS, 'chu ky', (ft) => labels[ft] ?? ft);
    expect(filtered).toHaveLength(1);
    expect(filtered[0]?.fieldTypes).toEqual(['signature']);

    const byKey = filterStudioPaletteGroups(STUDIO_PALETTE_GROUPS, 'pricing', (ft) => labels[ft] ?? ft);
    expect(byKey).toHaveLength(1);
    expect(byKey[0]?.fieldTypes).toEqual(['pricing_table']);
  });

  it('snaps left/center/right X and top/middle/bottom Y edges within 0.012 threshold', () => {
    const peer: NormalizedBox = { xNorm: 0.2, yNorm: 0.3, wNorm: 0.24, hNorm: 0.08 };
    const candidate: NormalizedBox = { xNorm: 0.208, yNorm: 0.307, wNorm: 0.24, hNorm: 0.08 };
    const snapped = snapFieldBoxToPeers(candidate, [peer], 'move', STUDIO_SNAP_THRESHOLD);
    expect(snapped.box.xNorm).toBeCloseTo(0.2, 5);
    expect(snapped.box.yNorm).toBeCloseTo(0.3, 5);
    expect(snapped.guides).toEqual([
      { axis: 'x', position: 0.2 },
      { axis: 'y', position: 0.3 },
    ]);

    // Outside threshold -> no snap
    const farCandidate: NormalizedBox = { xNorm: 0.25, yNorm: 0.5, wNorm: 0.24, hNorm: 0.08 };
    const unsnapped = snapFieldBoxToPeers(farCandidate, [peer], 'move', STUDIO_SNAP_THRESHOLD);
    expect(unsnapped.guides).toEqual([]);
    expect(unsnapped.box.xNorm).toBeCloseTo(0.25, 5);

    // Resize mode snaps right/bottom edge
    const resizeCandidate: NormalizedBox = { xNorm: 0.1, yNorm: 0.2, wNorm: 0.335, hNorm: 0.175 };
    const resized = snapFieldBoxToPeers(resizeCandidate, [peer], 'resize', STUDIO_SNAP_THRESHOLD);
    expect(resized.box.xNorm + resized.box.wNorm).toBeCloseTo(peer.xNorm + peer.wNorm, 5);
    expect(resized.box.yNorm + resized.box.hNorm).toBeCloseTo(peer.yNorm + peer.hNorm, 5);
  });

  it('supports Undo/Redo history with deep cloning, no-op dedupe, and 50-snapshot cap', () => {
    let history = createFieldHistory([]);
    expect(canUndoFieldHistory(history)).toBe(false);
    expect(canRedoFieldHistory(history)).toBe(false);

    const f1 = makeField({ localId: 'f-1', xNorm: 0.1 });
    history = pushFieldHistory(history, [f1]);
    expect(canUndoFieldHistory(history)).toBe(true);
    expect(history.present).toHaveLength(1);

    // Pushing identical snapshot is a no-op
    const same = pushFieldHistory(history, [makeField({ localId: 'f-1', xNorm: 0.1 })]);
    expect(same).toBe(history);

    // Undo and Redo
    const undone = undoFieldHistory(history);
    expect(undone.present).toHaveLength(0);
    expect(canRedoFieldHistory(undone)).toBe(true);
    const redone = redoFieldHistory(undone);
    expect(redone.present).toHaveLength(1);
    expect(redone.present[0]?.localId).toBe('f-1');

    // Drag commit pushes 1 clean undo step
    const moved = [makeField({ localId: 'f-1', xNorm: 0.5 })];
    const committed = commitDraggedFieldHistory(redone, redone.present, moved);
    expect(committed.present[0]?.xNorm).toBe(0.5);
    expect(undoFieldHistory(committed).present[0]?.xNorm).toBe(0.1);

    // Capped at STUDIO_HISTORY_MAX_SNAPSHOTS (50)
    let capped = createFieldHistory([]);
    for (let i = 1; i <= STUDIO_HISTORY_MAX_SNAPSHOTS + 15; i += 1) {
      capped = pushFieldHistory(capped, [makeField({ localId: `f-${i}`, xNorm: (i % 70) / 100 })]);
    }
    expect(capped.past).toHaveLength(STUDIO_HISTORY_MAX_SNAPSHOTS);
  });

  it('clamps drag-drop coordinates and validates drag payload', () => {
    expect(decodeStudioDragPayload(encodeStudioDragPayload('signature'))).toBe('signature');
    expect(decodeStudioDragPayload('signature')).toBeNull();
    expect(decodeStudioDragPayload('unknown_type')).toBeNull();
    expect(decodeStudioDragPayload('')).toBeNull();

    expect(
      computeDropNormalizedCoords(150, 200, { left: 100, top: 100, width: 200, height: 400 }),
    ).toEqual({ xNorm: 0.25, yNorm: 0.25 });
    expect(
      computeDropNormalizedCoords(50, 900, { left: 100, top: 100, width: 200, height: 400 }),
    ).toEqual({ xNorm: 0, yNorm: 1 });
    expect(
      computeDropNormalizedCoords(100, 100, { left: 0, top: 0, width: 0, height: 400 }),
    ).toBeNull();
  });

  it('matches Undo/Redo keyboard shortcuts and ignores editable targets', () => {
    expect(matchStudioHistoryShortcut({ key: 'z', metaKey: true, ctrlKey: false, shiftKey: false, altKey: false })).toBe('undo');
    expect(matchStudioHistoryShortcut({ key: 'z', metaKey: true, ctrlKey: false, shiftKey: true, altKey: false })).toBe('redo');
    expect(matchStudioHistoryShortcut({ key: 'y', metaKey: false, ctrlKey: true, shiftKey: false, altKey: false })).toBe('redo');
    expect(
      matchStudioHistoryShortcut({
        key: 'z',
        metaKey: true,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
        target: { tagName: 'INPUT' },
      }),
    ).toBeNull();
    expect(isEditableEventTarget({ tagName: 'TEXTAREA' })).toBe(true);
    expect(isEditableEventTarget({ tagName: 'SELECT' })).toBe(true);
    expect(isEditableEventTarget({ tagName: 'DIV', isContentEditable: true })).toBe(true);
    expect(isEditableEventTarget({ tagName: 'BUTTON' })).toBe(false);
  });

  it('counts fields by signer/page, parses ?studio=1, and persists coachmark dismissal per org', () => {
    const fields = [
      makeField({ localId: '1', signerId: 's1', pageNumber: 1 }),
      makeField({ localId: '2', signerId: 's1', pageNumber: 2 }),
      makeField({ localId: '3', signerId: 's2', pageNumber: 2 }),
    ];
    expect(countFieldsBySigner(fields).get('s1')).toBe(2);
    expect(countFieldsBySigner(fields).get('s2')).toBe(1);
    expect(countFieldsByPage(fields).get(1)).toBe(1);
    expect(countFieldsByPage(fields).get(2)).toBe(2);

    expect(hasStudioQueryParam('?studio=1')).toBe(true);
    expect(hasStudioQueryParam('?foo=bar&studio=1')).toBe(true);
    expect(hasStudioQueryParam('?studio=0')).toBe(false);
    expect(hasStudioQueryParam('')).toBe(false);

    // B1 authorization gate: viewer role must never get draft edit / Prepare Studio controls
    expect(
      canEditDraftEnvelope({
        isDraft: true,
        canChangeDraft: true,
        isApprovalLocked: false,
        role: 'viewer',
      }),
    ).toBe(false);
    expect(
      canEditDraftEnvelope({
        isDraft: true,
        canChangeDraft: true,
        isApprovalLocked: false,
        role: 'member',
      }),
    ).toBe(true);
    expect(
      canEditDraftEnvelope({
        isDraft: true,
        canChangeDraft: true,
        isApprovalLocked: true,
        role: 'owner',
      }),
    ).toBe(false);

    const store = new Map<string, string>();
    const mockStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
    };
    expect(readStudioCoachmarkDismissed('org-1', mockStorage)).toBe(false);
    writeStudioCoachmarkDismissed('org-1', mockStorage);
    expect(readStudioCoachmarkDismissed('org-1', mockStorage)).toBe(true);
    expect(readStudioCoachmarkDismissed('org-2', mockStorage)).toBe(false);
  });

  it('keeps vi.ts and en.ts sign.prepareStudio keys in 100% parity with zero em/en dashes', () => {
    const viKeys = Object.keys(viCatalog.sign.prepareStudio).sort();
    const enKeys = Object.keys(en.sign.prepareStudio).sort();
    expect(enKeys).toEqual(viKeys);
    expect(Object.keys(en.sign.prepareStudio.groups).sort()).toEqual(
      Object.keys(viCatalog.sign.prepareStudio.groups).sort(),
    );
    expect(Object.keys(en.sign.prepareStudio.coachmark).sort()).toEqual(
      Object.keys(viCatalog.sign.prepareStudio.coachmark).sort(),
    );
    const serialized = JSON.stringify({ vi: viCatalog.sign.prepareStudio, en: en.sign.prepareStudio });
    expect(serialized).not.toMatch(/[\u2013\u2014]/);
  });

  it('SSR renders full-screen 3-pane Prepare Studio in VI and EN with all required testids', () => {
    const signers: SignSignerRecord[] = [
      {
        id: 's1',
        name: 'Nguyễn Văn A',
        email: 'a@example.com',
        phone: null,
        signerRole: 'signer',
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
        createdAt: '2026-12-14T00:00:00Z',
        updatedAt: '2026-12-14T00:00:00Z',
      },
    ];
    for (const locale of ['vi', 'en'] as const) {
      const html = renderWithIntl(
        locale,
        <SignPrepareStudio
          open
          onClose={() => {}}
          orgKey="org-demo"
          envelopeTitle="Hợp đồng dịch vụ 2026"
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
          activeSignerId="s1"
          onSelectSigner={() => {}}
          onAddSelfSigner={() => {}}
          canAddSelfSigner
          fields={[makeField({ signerId: 's1' })]}
          fieldsOnDoc={[makeField({ signerId: 's1' })]}
          proposals={[]}
          selectedFieldId={null}
          onSelectField={() => {}}
          onAddField={() => {}}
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
          signingSignersCount={1}
          onInitialAllSigners={() => {}}
          initialCoverage={{ coveredPages: 0, targetPages: 1 }}
          docInitialsCount={0}
          onClearPlacedInitials={() => {}}
          canUndo
          canRedo={false}
          onUndo={() => {}}
          onRedo={() => {}}
          snappingEnabled
          onToggleSnapping={() => {}}
          onOpenPreview={() => {}}
          canPreview
          fieldsDirty
          savingFields={false}
          onSaveDraft={() => {}}
          canSend
          onOpenSend={() => {}}
          onVySuggestFields={() => {}}
          inspectorContent={null}
        />,
      );
      expect(html).toContain('data-testid="sign-prepare-studio"');
      expect(html).toContain('data-testid="palette-add-signature"');
      expect(html).toContain('data-testid="palette-add-pricing_table"');
      expect(html).toContain('data-testid="palette-quick-add-id-photo"');
      expect(html).toContain('data-testid="studio-snapping-toggle"');
      expect(html).toContain('data-testid="studio-thumbnails-rail"');
      expect(html).toContain('data-testid="pdf-floating-toolbar"');
      expect(html).toContain('data-testid="studio-palette-group-signature"');
      expect(html).toContain('data-testid="studio-palette-group-inputs"');
      expect(html).toContain('data-testid="studio-palette-group-advanced"');
      expect(html).toContain('data-testid="studio-right-rail-toggle"');
      // Center canvas clutter removed so PDF starts directly beneath the compact topbar (#13297)
      expect(html).not.toContain('data-testid="studio-coachmark"');
      expect(html).not.toContain('data-testid="studio-role-balance-bar"');
      expect(html).not.toContain('data-testid="studio-field-checklist"');
      // Single consolidated zoom control (no duplicate in topbar + PDF header)
      expect(html.match(/data-testid="studio-zoom-value"/g)).toHaveLength(1);
      // Advanced disclosure starts collapsed inside Studio (@ludy/ui Collapsible)
      expect(html).toContain('data-testid="studio-palette-advanced-trigger"');
      const advTriggerTag = html.match(/<button[^>]*data-testid="studio-palette-advanced-trigger"[^>]*>/)?.[0] ?? '';
      expect(advTriggerTag).toContain('aria-expanded="false"');
      expect(html).toContain('data-testid="sign-save-fields-btn"');
      expect(html).toContain('data-testid="sign-send-open-btn"');
      expect(html).toContain('data-testid="studio-vy-suggest-btn"');
      expect(html).toContain('role="status"');
      expect(html).not.toMatch(/[\u2013\u2014]/);
    }

    // Disabled Send button renders accessible explanation tooltip/toggletip (#13297)
    const disabledSendHtml = renderWithIntl(
      'vi',
      <SignPrepareStudio
        open
        onClose={() => {}}
        orgKey="org-demo"
        envelopeTitle="Hợp đồng dịch vụ 2026"
        pdfBytes={null}
        pageNumber={1}
        pageCount={1}
        scale={1}
        onPageChange={() => {}}
        onScaleChange={() => {}}
        documents={[]}
        activeDocKey="doc-1"
        onSelectDocument={() => {}}
        signers={signers}
        activeSignerId="s1"
        onSelectSigner={() => {}}
        fields={[]}
        fieldsOnDoc={[]}
        proposals={[]}
        selectedFieldId={null}
        onSelectField={() => {}}
        onAddField={() => {}}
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
        signingSignersCount={1}
        onInitialAllSigners={() => {}}
        initialCoverage={{ coveredPages: 0, targetPages: 0 }}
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
        sendDisabledReason="Mỗi người ký cần ít nhất một ô Chữ ký trên tài liệu."
        onOpenSend={() => {}}
        inspectorContent={null}
      />,
    );
    expect(disabledSendHtml).toContain('data-testid="studio-send-disabled-hint-btn"');
    expect(disabledSendHtml).toContain('data-testid="studio-send-disabled-reason"');
    expect(disabledSendHtml).toContain('data-testid="studio-recipient-add-sig-s1"');

    // Single-page PDF hides useless Up/Down/Delete page controls while keeping Rotate 90° (#13297)
    const onePageRail = renderWithIntl(
      'vi',
      <PdfPageThumbnailsRail
        pdfBytes={null}
        pageCount={1}
        activePage={1}
        fieldsOnDoc={[]}
        onSelectPage={() => {}}
        canPrepPages
        onApplyPagePrep={() => {}}
      />,
    );
    expect(onePageRail).toContain('data-testid="studio-page-rotate-1"');
    expect(onePageRail).not.toContain('data-testid="studio-page-up-1"');
    expect(onePageRail).not.toContain('data-testid="studio-page-down-1"');
    expect(onePageRail).not.toContain('data-testid="studio-page-delete-1"');

    // Multi-page PDF keeps all 4 page-prep buttons visible
    const multiPageRail = renderWithIntl(
      'vi',
      <PdfPageThumbnailsRail
        pdfBytes={null}
        pageCount={2}
        activePage={1}
        fieldsOnDoc={[]}
        onSelectPage={() => {}}
        canPrepPages
        onApplyPagePrep={() => {}}
      />,
    );
    expect(multiPageRail).toContain('data-testid="studio-page-rotate-1"');
    expect(multiPageRail).toContain('data-testid="studio-page-up-1"');
    expect(multiPageRail).toContain('data-testid="studio-page-down-1"');
    expect(multiPageRail).toContain('data-testid="studio-page-delete-1"');

    // Zero duplicate palette labels across fieldLabels and contactPresets (no duplicate "Họ tên")
    const viLabels = [
      ...Object.values(viCatalog.sign.prepareStudio.fieldLabels),
      ...Object.values(viCatalog.sign.prepareStudio.contactPresets),
    ];
    expect(new Set(viLabels).size).toBe(viLabels.length);
    const enLabels = [
      ...Object.values(en.sign.prepareStudio.fieldLabels),
      ...Object.values(en.sign.prepareStudio.contactPresets),
    ];
    expect(new Set(enLabels).size).toBe(enLabels.length);

    // Multi-page VI floating pill overrides NativeSelect sm radius specificity and uses compact desktop spacing (#13314)
    const multiPageStudioVi = renderWithIntl(
      'vi',
      <SignPrepareStudio
        open
        onClose={() => {}}
        orgKey="org-demo"
        envelopeTitle="Hợp đồng nhiều trang 2026"
        pdfBytes={null}
        pageNumber={1}
        pageCount={5}
        scale={1}
        onPageChange={() => {}}
        onScaleChange={() => {}}
        documents={[]}
        activeDocKey="doc-1"
        onSelectDocument={() => {}}
        signers={signers}
        activeSignerId="s1"
        onSelectSigner={() => {}}
        fields={[]}
        fieldsOnDoc={[]}
        proposals={[]}
        selectedFieldId={null}
        onSelectField={() => {}}
        onAddField={() => {}}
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
        signingSignersCount={1}
        onInitialAllSigners={() => {}}
        initialCoverage={{ coveredPages: 0, targetPages: 5 }}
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
        canSend
        onOpenSend={() => {}}
        inspectorContent={null}
      />,
    );
    expect(multiPageStudioVi).toContain('data-testid="pdf-floating-toolbar"');
    expect(multiPageStudioVi).toContain('[&amp;&gt;select[data-size=sm]]:rounded-full');
    expect(multiPageStudioVi).toContain('lg:px-2');
    expect(multiPageStudioVi).toContain('lg:min-w-8');

    // senderPrefill.emptyHint matches the current Nhập liệu / Nâng cao (Inputs / Advanced) group names (#13314)
    const viEmptyHint = viCatalog.sign.prepareStudio.senderPrefill.emptyHint;
    const enEmptyHint = en.sign.prepareStudio.senderPrefill.emptyHint;
    expect(viEmptyHint).toContain('Nhập liệu');
    expect(viEmptyHint).toContain('Nâng cao');
    expect(viEmptyHint).not.toContain('Thông tin liên hệ');
    expect(viEmptyHint).not.toMatch(/[\u2013\u2014]/);
    expect(viEmptyHint).not.toMatch(/Hỏi\s+\w+/);
    expect(enEmptyHint).toContain('Inputs');
    expect(enEmptyHint).toContain('Advanced');
    expect(enEmptyHint).not.toContain('Contact Info');
    expect(enEmptyHint).not.toMatch(/[\u2013\u2014]/);
  });

  it('keeps missingSignatureShort visible without + Sign, suppresses fallback hint while loading, and parameterizes hint ARIA (#13437)', () => {
    const signer: SignSignerRecord = {
      id: 's1',
      name: 'An',
      email: 'an@example.com',
      phone: null,
      signerRole: 'signer',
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
      createdAt: '2026-12-14T00:00:00Z',
      updatedAt: '2026-12-14T00:00:00Z',
    };
    const basePaletteProps = {
      signers: [signer],
      activeSignerId: 's1',
      onSelectSigner: () => {},
      fields: [],
      onAddField: () => {},
      onAddAttachmentPack: () => {},
      effectivePageCount: 1,
      initialAllPosition: 'bottom-right' as const,
      onChangeInitialAllPosition: () => {},
      initialAllScope: 'preceding' as const,
      onChangeInitialAllScope: () => {},
      onInitialAllPrecedingPages: () => {},
      signingSignersCount: 1,
      onInitialAllSigners: () => {},
      initialCoverage: { coveredPages: 0, targetPages: 0 },
      docInitialsCount: 0,
      onClearPlacedInitials: () => {},
    };

    // Inline palette without onQuickAddSignature keeps warning text visible (not color-only).
    const noQuickAddHtml = renderWithIntl(
      'en',
      <SignFieldPalettePanel {...basePaletteProps} editable />,
    );
    expect(noQuickAddHtml).toContain('data-testid="studio-recipient-missing-sig-s1"');
    expect(noQuickAddHtml).toContain(en.sign.prepareStudio.missingSignatureShort);
    expect(noQuickAddHtml).not.toContain('class="sr-only" data-testid="studio-recipient-missing-sig-s1"');
    expect(noQuickAddHtml).not.toContain('data-testid="studio-recipient-add-sig-s1"');

    // Read-only palette without + Sign button also keeps warning text visible.
    const readOnlyHtml = renderWithIntl(
      'vi',
      <SignFieldPalettePanel
        {...basePaletteProps}
        editable={false}
        onQuickAddSignature={() => {}}
      />,
    );
    expect(readOnlyHtml).toContain(viCatalog.sign.prepareStudio.missingSignatureShort);
    expect(readOnlyHtml).not.toContain('class="sr-only" data-testid="studio-recipient-missing-sig-s1"');

    // Studio with + Sign keeps screen-reader-only warning text next to the visible + Sign button.
    const withQuickAddHtml = renderWithIntl(
      'en',
      <SignFieldPalettePanel
        {...basePaletteProps}
        editable
        onQuickAddSignature={() => {}}
      />,
    );
    expect(withQuickAddHtml).toContain('data-testid="studio-recipient-add-sig-s1"');
    expect(withQuickAddHtml).toContain('class="sr-only" data-testid="studio-recipient-missing-sig-s1"');

    const baseStudioProps = {
      open: true,
      onClose: () => {},
      orgKey: 'org-13437',
      envelopeTitle: 'Test',
      pdfBytes: null,
      pageNumber: 1,
      pageCount: 1,
      scale: 1,
      onPageChange: () => {},
      onScaleChange: () => {},
      documents: [],
      activeDocKey: 'd1',
      onSelectDocument: () => {},
      signers: [signer],
      activeSignerId: 's1',
      onSelectSigner: () => {},
      fields: [],
      fieldsOnDoc: [],
      proposals: [],
      selectedFieldId: null,
      onSelectField: () => {},
      onAddField: () => {},
      onUpdateFieldBox: () => {},
      onDeleteField: () => {},
      onApplyProposal: () => {},
      onDismissProposal: () => {},
      onAddAttachmentPack: () => {},
      initialAllPosition: 'bottom-right' as const,
      onChangeInitialAllPosition: () => {},
      initialAllScope: 'preceding' as const,
      onChangeInitialAllScope: () => {},
      onInitialAllPrecedingPages: () => {},
      signingSignersCount: 1,
      onInitialAllSigners: () => {},
      initialCoverage: { coveredPages: 0, targetPages: 0 },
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
      canSend: false,
      onOpenSend: () => {},
      inspectorContent: null,
    };

    // Pending primaryActionLoading suppresses missing-signature fallback hint.
    const loadingHtml = renderWithIntl(
      'en',
      <SignPrepareStudio {...baseStudioProps} primaryActionLoading />,
    );
    expect(loadingHtml).not.toContain('data-testid="studio-send-disabled-hint-btn"');
    expect(loadingHtml).not.toContain(en.sign.prepareStudio.sendDisabledDefault);

    // Parameterized hint ARIA reflects the active primary action label in EN and VI.
    const defaultEnHtml = renderWithIntl('en', <SignPrepareStudio {...baseStudioProps} />);
    expect(defaultEnHtml).toContain('aria-label="Why Send is disabled"');

    const defaultViHtml = renderWithIntl('vi', <SignPrepareStudio {...baseStudioProps} />);
    expect(defaultViHtml).toContain('aria-label="Lý do nút Gửi ký chưa khả dụng"');

    const customEnHtml = renderWithIntl(
      'en',
      <SignPrepareStudio {...baseStudioProps} primaryActionLabel="Activate template" />,
    );
    expect(customEnHtml).toContain('aria-label="Why Activate template is disabled"');
    expect(customEnHtml).not.toContain('Why Send is disabled');

    const customViHtml = renderWithIntl(
      'vi',
      <SignPrepareStudio {...baseStudioProps} primaryActionLabel="Kích hoạt mẫu" />,
    );
    expect(customViHtml).toContain('aria-label="Lý do nút Kích hoạt mẫu chưa khả dụng"');
    expect(customViHtml).not.toContain('Lý do nút Gửi ký chưa khả dụng');
  });
});
