// SPDX-License-Identifier: AGPL-3.0-only
// Unit and SSR tests for Slice 70 (#8286): Vietnam SME vertical service packet presets and 1-tap multi-doc bundle composer.
import { Decimal } from '@ludy/l10n-vn';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';
import {
  SIGN_BUNDLE_MAX_BYTES,
  SIGN_CUSTOM_PRESETS_MAX,
  SIGN_PACKET_MAX_DOCS,
  SIGN_PACKET_MIN_DOCS,
  SIGN_VERTICAL_PACKET_PRESETS,
  SIGN_VERTICAL_PACKET_PRESET_IDS,
  addComposerDocument,
  buildComposerDocVariablesList,
  buildComposerDocsFromKinds,
  buildComposerDocsFromPreset,
  deleteCustomPacketPreset,
  executeComposedBundleAction,
  formatLocalIsoDate,
  getVerticalPacketPreset,
  loadSavedCustomPacketPresets,
  parseComposerContractValue,
  recommendMissingPacketDocuments,
  removeComposerDocument,
  reorderComposerDocument,
  saveCustomPacketPreset,
  validateComposerByteBudget,
  validateComposerSelection,
  type ComposedBundleExecutionApi,
  type StorageLike,
} from '../src/lib/sign-packet-presets.ts';
import { SIGN_STARTER_BUNDLES } from '../src/lib/sign-starter-bundles.ts';

const aiState = vi.hoisted(() => ({
  status: 'ready' as 'ready' | 'off' | 'budgetStop',
}));

vi.mock('@ludy/ui/components/dialog', async () => {
  const { createElement } = await import('react');
  const wrap =
    (tag: string) =>
    ({ children, className, ...rest }: { children?: ReactNode | undefined; className?: string } & Record<string, unknown>) =>
      createElement(
        tag,
        {
          ...(className ? { className } : {}),
          ...(typeof rest['data-testid'] === 'string' ? { 'data-testid': rest['data-testid'] } : {}),
        },
        children,
      );
  return {
    Dialog: ({ open = true, children }: { open?: boolean; children?: ReactNode }) =>
      open ? createElement('div', { 'data-slot': 'dialog' }, children) : null,
    DialogClose: wrap('button'),
    DialogContent: wrap('div'),
    DialogDescription: wrap('p'),
    DialogFooter: wrap('div'),
    DialogHeader: wrap('div'),
    DialogTitle: wrap('h2'),
  };
});

vi.mock('../src/lib/ai-availability.ts', () => ({
  useAiAvailability: () => ({
    status: aiState.status,
    resetAt: null,
    percent: null,
  }),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (options?: { input?: unknown }) => ({
            queryKey: options?.input === undefined ? path : [...path, options.input],
            queryFn: () => Promise.reject(new Error('not fetched')),
          });
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: new QC({ defaultOptions: { queries: { retry: false } } }),
    client: {},
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
    apiFetch: vi.fn(),
    fetchFile: vi.fn(),
    uploadFiles: vi.fn(),
  };
});

const { SignBundleComposerDialog } = await import('../src/components/sign/sign-bundle-composer-dialog.tsx');
const { SignBundleStarterGallery } = await import('../src/components/sign/sign-bundle-starter-gallery.tsx');

function createMemoryStorage(): StorageLike & { store: Map<string, string> } {
  const store = new Map<string, string>();
  return {
    store,
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
    removeItem: (key: string) => {
      store.delete(key);
    },
  };
}

function renderWithLocale(locale: 'vi' | 'en', node: ReactNode): string {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('sign-packet-presets vertical catalog & composer engine (Slice 70)', () => {
  it('defines 5 Vietnam SME vertical multi-doc presets with 2-4 docs and 6 pre-placed fields per doc', () => {
    expect(SIGN_VERTICAL_PACKET_PRESETS.map((p) => p.id)).toEqual([...SIGN_VERTICAL_PACKET_PRESET_IDS]);
    expect(SIGN_VERTICAL_PACKET_PRESETS).toHaveLength(5);

    for (const preset of SIGN_VERTICAL_PACKET_PRESETS) {
      expect(preset.documents.length).toBeGreaterThanOrEqual(2);
      expect(preset.documents.length).toBeLessThanOrEqual(4);
      expect(preset.defaultRolesCount).toBe(2);
      expect(preset.defaultFieldsCount).toBe(preset.documents.length * 6);
      expect(preset.titleVi).not.toMatch(/[\u2013\u2014]/);
      expect(preset.titleEn).not.toMatch(/[\u2013\u2014]/);
    }

    // Distribution pack aligns Party A = Buyer/Distributor and Party B = Seller/Supplier to match goods_purchase.
    const dist = getVerticalPacketPreset('distribution_logistics');
    expect(dist.partyALabelEn).toContain('Buyer');
    expect(dist.partyBLabelEn).toContain('Seller');
    expect(formatLocalIsoDate(new Date(2026, 11, 12, 1, 30, 0))).toBe('2026-12-12');
  });

  it('adds, removes, and reorders documents while enforcing 2-5 doc bounds and 25 MiB byte cap', () => {
    let docs = buildComposerDocsFromPreset(getVerticalPacketPreset('agency_retainer'));
    expect(docs).toHaveLength(3);
    expect(validateComposerSelection(docs)).toEqual({ ok: true });

    // Reorder down and up cleanly without mutating original array
    const originalFirstId = docs[0]!.id;
    const movedDown = reorderComposerDocument(docs, 0, 'down');
    expect(docs[0]!.id).toBe(originalFirstId);
    expect(movedDown[1]!.id).toBe(originalFirstId);

    const movedBackUp = reorderComposerDocument(movedDown, 1, 'up');
    expect(movedBackUp[0]!.id).toBe(originalFirstId);

    // Add up to 5 docs, then block adding a 6th
    docs = addComposerDocument(docs, 'liquidation_minutes');
    docs = addComposerDocument(docs, 'goods_purchase');
    expect(docs).toHaveLength(SIGN_PACKET_MAX_DOCS);
    const capped = addComposerDocument(docs, 'office_house_lease');
    expect(capped).toHaveLength(SIGN_PACKET_MAX_DOCS);

    // Remove down to 2 docs, then refuse removing below min 2
    docs = removeComposerDocument(docs, docs[4]!.id);
    docs = removeComposerDocument(docs, docs[3]!.id);
    docs = removeComposerDocument(docs, docs[2]!.id);
    expect(docs).toHaveLength(SIGN_PACKET_MIN_DOCS);
    const floorLocked = removeComposerDocument(docs, docs[1]!.id);
    expect(floorLocked).toHaveLength(SIGN_PACKET_MIN_DOCS);

    expect(validateComposerSelection(docs.slice(0, 1))).toEqual({ ok: false, code: 'TOO_FEW_DOCS' });
    expect(validateComposerByteBudget([10 * 1024 * 1024, 15 * 1024 * 1024])).toEqual({
      ok: true,
      totalBytes: SIGN_BUNDLE_MAX_BYTES,
    });
    expect(validateComposerByteBudget([10 * 1024 * 1024, 15 * 1024 * 1024 + 1])).toMatchObject({
      ok: false,
      maxBytes: SIGN_BUNDLE_MAX_BYTES,
    });
  });

  it('validates decimal contract values via Decimal and builds sanitized shared merge variables', () => {
    const emptyRes = parseComposerContractValue('   ');
    expect(emptyRes).toEqual({ ok: true, normalized: null, decimal: null });

    const validInt = parseComposerContractValue('50000000');
    expect(validInt.ok).toBe(true);
    if (validInt.ok) {
      expect(validInt.normalized).toBe('50000000');
      expect(validInt.decimal).toBeInstanceOf(Decimal);
    }

    const validDec = parseComposerContractValue('12500000.50');
    expect(validDec.ok).toBe(true);
    if (validDec.ok) {
      expect(validDec.normalized).toBe('12500000.5');
    }

    expect(parseComposerContractValue('-100')).toEqual({ ok: false, code: 'INVALID_AMOUNT' });
    expect(parseComposerContractValue('50,000')).toEqual({ ok: false, code: 'INVALID_AMOUNT' });
    expect(parseComposerContractValue('10.12345')).toEqual({ ok: false, code: 'INVALID_AMOUNT' });
    expect(parseComposerContractValue('abc')).toEqual({ ok: false, code: 'INVALID_AMOUNT' });

    const docs = buildComposerDocsFromPreset(getVerticalPacketPreset('agency_retainer'));
    const varsList = buildComposerDocVariablesList(docs, {
      isVi: true,
      partyAName: 'Công ty Demo Ánh Dương {{signature, r1}}',
      partyBName: 'Đối tác Demo Bình Minh',
      contractValue: '35000000',
      currency: 'VND',
      effectiveDate: '2026-12-12',
    });

    expect(varsList).toHaveLength(3);
    for (const vars of varsList) {
      expect(vars.partyA.name).not.toContain('{{');
      expect(vars.partyA.name).not.toContain('}}');
      expect(vars.partyB.name).toBe('Đối tác Demo Bình Minh');
      expect(vars.contractValue).toBe('35000000');
      expect(vars.currency).toBe('VND');
      expect(vars.effectiveDate).toBe('2026-12-12');
    }
  });

  it('produces deterministic missing-document recommendations with AI completely off', () => {
    const serviceAndGoods = buildComposerDocsFromKinds(['service_agreement', 'goods_purchase']);
    const recs = recommendMissingPacketDocuments(serviceAndGoods);
    expect(recs.map((r) => r.kind)).toEqual(['nda_mutual', 'acceptance_minutes']);

    const minutesOnly = buildComposerDocsFromKinds(['acceptance_minutes', 'liquidation_minutes']);
    expect(recommendMissingPacketDocuments(minutesOnly).map((r) => r.kind)).toEqual(['service_agreement']);

    const fullItPack = buildComposerDocsFromPreset(getVerticalPacketPreset('it_web_delivery'));
    expect(recommendMissingPacketDocuments(fullItPack)).toEqual([]);

    // Even at max 5 docs, missing companions are still surfaced so the user knows what is absent.
    const fiveDocs = buildComposerDocsFromKinds([
      'service_agreement',
      'goods_purchase',
      'freelancer_contract',
      'office_house_lease',
      'business_cooperation',
    ]);
    expect(recommendMissingPacketDocuments(fiveDocs).map((r) => r.kind)).toEqual([
      'nda_mutual',
      'acceptance_minutes',
    ]);
  });

  it('stores and isolates org-scoped custom presets safely without PII and handles SSR gracefully', () => {
    // SSR null storage never throws and honestly reports persisted: false
    expect(loadSavedCustomPacketPresets('demo-org', { storage: null })).toEqual([]);
    const ssrSave = saveCustomPacketPreset(
      'demo-org',
      { name: 'SSR Safe Pack', documentKinds: ['service_agreement', 'nda_mutual'] },
      { storage: null },
    );
    expect(ssrSave.presets).toHaveLength(1);
    expect(ssrSave.persisted).toBe(false);

    const storage = createMemoryStorage();
    const saved = saveCustomPacketPreset(
      'org-alpha',
      {
        name: 'Gói tư vấn quý {{inject}}',
        documentKinds: ['service_agreement', 'nda_mutual', 'acceptance_minutes'],
        currency: 'USD',
      },
      { storage, now: new Date('2026-12-12T06:00:00Z') },
    );
    expect(saved.persisted).toBe(true);
    expect(saved.presets).toHaveLength(1);
    expect(saved.presets[0]!.name).not.toContain('{{');
    expect(saved.presets[0]!.currency).toBe('USD');

    // Tenant isolation: org-beta cannot read org-alpha presets, empty org scope stores nothing
    expect(loadSavedCustomPacketPresets('org-beta', { storage })).toEqual([]);
    expect(loadSavedCustomPacketPresets('', { storage })).toEqual([]);

    // Verify stored JSON carries zero PII fields
    const rawJson = [...storage.store.values()][0] ?? '';
    expect(rawJson).not.toContain('partyA');
    expect(rawJson).not.toContain('partyB');
    expect(rawJson).not.toContain('contractValue');
    expect(rawJson).not.toContain('taxCode');

    // Bounded to SIGN_CUSTOM_PRESETS_MAX (10)
    for (let i = 1; i <= 14; i += 1) {
      saveCustomPacketPreset(
        'org-alpha',
        { name: `Preset ${i}`, documentKinds: ['service_agreement', 'nda_mutual'] },
        { storage, now: new Date(`2026-12-12T06:${String(i).padStart(2, '0')}:00Z`) },
      );
    }
    const afterCap = loadSavedCustomPacketPresets('org-alpha', { storage });
    expect(afterCap).toHaveLength(SIGN_CUSTOM_PRESETS_MAX);

    const afterDelete = deleteCustomPacketPreset('org-alpha', afterCap[0]!.id, { storage });
    expect(afterDelete.persisted).toBe(true);
    expect(afterDelete.presets).toHaveLength(SIGN_CUSTOM_PRESETS_MAX - 1);

    // Corrupted JSON degrades cleanly to empty list
    storage.setItem('ludy.sign.packetPresets.v1:org-corrupt', '{bad-json');
    expect(loadSavedCustomPacketPresets('org-corrupt', { storage })).toEqual([]);
  });

  it('executes 1-tap draft envelope and draft template creation using offline PDF fallback without auto-sending', async () => {
    const docs = buildComposerDocsFromPreset(getVerticalPacketPreset('agency_retainer'));
    let fileSeq = 0;
    let docSeq = 0;
    let signerSeq = 0;

    const api: ComposedBundleExecutionApi = {
      renderStarterContractPdf: vi.fn().mockRejectedValue(new Error('offline-fallback')),
      uploadSignPdf: vi.fn().mockImplementation(async () => ({ fileId: `file-${++fileSeq}` })),
      createTemplate: vi.fn().mockResolvedValue({ templateId: 'tpl-70' }),
      addTemplateDocument: vi.fn().mockResolvedValue({}),
      setTemplateRoles: vi.fn().mockResolvedValue({}),
      setTemplateFields: vi.fn().mockResolvedValue({}),
      createEnvelope: vi.fn().mockResolvedValue({ envelopeId: 'env-70' }),
      addEnvelopeDocument: vi.fn().mockImplementation(async () => ({ documentId: `doc-${++docSeq}` })),
      addSigner: vi.fn().mockImplementation(async () => ({ signerId: `signer-${++signerSeq}` })),
      setFields: vi.fn().mockResolvedValue({}),
    };

    const draftRes = await executeComposedBundleAction({
      mode: 'draft',
      title: 'Gói Agency Demo',
      docs,
      shared: {
        isVi: true,
        partyAName: 'Công ty Demo Ánh Dương',
        partyBName: 'Agency Demo Sao Mai',
        contractValue: '24000000',
        currency: 'VND',
        effectiveDate: '2026-12-12',
      },
      api,
    });

    expect(draftRes).toEqual({
      ok: true,
      mode: 'draft',
      envelopeId: 'env-70',
      documentCount: 3,
      usedOfflineFallback: true,
      offlineFallbackCount: 3,
    });
    expect(api.uploadSignPdf).toHaveBeenCalledTimes(3);
    expect(api.createEnvelope).toHaveBeenCalledTimes(1);
    expect(api.addEnvelopeDocument).toHaveBeenCalledTimes(2);
    expect(api.addSigner).toHaveBeenCalledTimes(2);
    expect(api.setFields).toHaveBeenCalledTimes(1);

    const templateRes = await executeComposedBundleAction({
      mode: 'template',
      title: 'Mẫu Gói Agency Demo',
      docs,
      shared: {
        isVi: true,
        partyAName: 'Công ty Demo Ánh Dương',
        partyBName: 'Agency Demo Sao Mai',
        effectiveDate: '2026-12-12',
      },
      api,
    });

    expect(templateRes).toEqual({
      ok: true,
      mode: 'template',
      templateId: 'tpl-70',
      documentCount: 3,
      usedOfflineFallback: true,
      offlineFallbackCount: 3,
    });
    expect(api.createTemplate).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'draft', copyRolesAndFields: false }),
    );
    expect(api.addTemplateDocument).toHaveBeenCalledTimes(2);
    expect(api.setTemplateRoles).toHaveBeenCalledTimes(1);
    expect(api.setTemplateFields).toHaveBeenCalledTimes(1);

    // Aborts cleanly if org context switches before upload
    const orgSwitchedRes = await executeComposedBundleAction({
      mode: 'draft',
      title: 'Org Switch Guard Test',
      docs,
      shared: { isVi: true },
      api,
      isContextActive: () => false,
    });
    expect(orgSwitchedRes).toEqual({ ok: false, code: 'ORG_CONTEXT_CHANGED' });

    // Enforces byte budget before uploading anything
    const tooSmallCapRes = await executeComposedBundleAction({
      mode: 'draft',
      title: 'Budget Overflow Test',
      docs,
      shared: { isVi: true },
      api,
      maxBytes: 100,
    });
    expect(tooSmallCapRes).toEqual({ ok: false, code: 'SIZE_LIMIT_EXCEEDED' });
  });
});

describe('SignBundleStarterGallery & SignBundleComposerDialog SSR + i18n parity', () => {
  beforeEach(() => {
    aiState.status = 'ready';
  });

  it('mounts composer trigger cleanly inside SignBundleStarterGallery without breaking Slice 53 contract', () => {
    const writerHtml = renderWithLocale('vi', <SignBundleStarterGallery canWrite orgName="Công ty Demo" />);
    expect(writerHtml).toContain('data-testid="sign-bundle-starter-gallery"');
    expect(writerHtml).toContain('data-testid="bundle-composer-open-btn"');
    expect(writerHtml).toContain('Tùy chỉnh bộ tài liệu');
    expect(writerHtml).toContain('min-h-11');
    for (const bundle of SIGN_STARTER_BUNDLES) {
      expect(writerHtml).toContain(`data-testid="bundle-starter-card-${bundle.id}"`);
    }

    const readonlyHtml = renderWithLocale('en', <SignBundleStarterGallery canWrite={false} />);
    expect(readonlyHtml).not.toContain('data-testid="bundle-composer-open-btn"');

    const collapsedHtml = renderWithLocale(
      'vi',
      <SignBundleStarterGallery canWrite collapsible defaultExpanded={false} />,
    );
    expect(collapsedHtml).not.toContain('data-testid="bundle-composer-open-btn"');
  });

  it('renders SignBundleComposerDialog in VI and EN with vertical presets, paired labels, and AI-off gate', () => {
    const viHtml = renderWithLocale(
      'vi',
      <SignBundleComposerDialog open onOpenChange={() => {}} canWrite orgName="Công ty Demo" orgScope="demo-org" />,
    );
    expect(viHtml).toContain('data-testid="sign-bundle-composer-dialog"');
    for (const presetId of SIGN_VERTICAL_PACKET_PRESET_IDS) {
      expect(viHtml).toContain(`data-testid="bundle-preset-btn-${presetId}"`);
    }
    expect(viHtml).toContain('data-testid="bundle-composer-completeness"');
    expect(viHtml).toContain('data-testid="bundle-composer-vy-btn"');
    expect(viHtml).toContain('data-testid="bundle-composer-create-draft"');
    expect(viHtml).toContain('data-testid="bundle-composer-create-template"');
    expect(viHtml).toContain('min-h-11');
    expect(viHtml).toMatch(/<label\b[^>]*\bfor="/);
    expect(viHtml).not.toContain('data-ai-blocked');
    expect(viHtml).not.toMatch(/[\u2013\u2014]/);

    aiState.status = 'off';
    const aiOffEnHtml = renderWithLocale(
      'en',
      <SignBundleComposerDialog open onOpenChange={() => {}} canWrite orgScope="demo-org" />,
    );
    expect(aiOffEnHtml).toContain('Multi-doc bundle composer');
    expect(aiOffEnHtml).toContain('data-ai-blocked="off"');
    expect(aiOffEnHtml).toContain('data-testid="bundle-composer-ai-off-note"');
    expect(aiOffEnHtml).toContain('data-testid="bundle-composer-completeness"');
    expect(aiOffEnHtml).not.toMatch(/[\u2013\u2014]/);
  });

  it('maintains strict VI/EN i18n parity and copy guardrails for sign.bundleComposer', () => {
    const viCatalog = catalog('vi') as { sign: { bundleComposer: Record<string, string> } };
    const enCatalog = catalog('en') as { sign: { bundleComposer: Record<string, string> } };
    const viKeys = Object.keys(viCatalog.sign.bundleComposer).sort();
    const enKeys = Object.keys(enCatalog.sign.bundleComposer).sort();

    expect(viKeys).toEqual(enKeys);
    expect(viKeys.length).toBeGreaterThanOrEqual(35);

    for (const key of viKeys) {
      const viVal = viCatalog.sign.bundleComposer[key]!;
      const enVal = enCatalog.sign.bundleComposer[key]!;
      expect(viVal.trim().length).toBeGreaterThan(0);
      expect(enVal.trim().length).toBeGreaterThan(0);
      expect(viVal.length).toBeLessThanOrEqual(140);
      expect(enVal.length).toBeLessThanOrEqual(140);
      expect(viVal).not.toMatch(/[\u2013\u2014]/);
      expect(enVal).not.toMatch(/[\u2013\u2014]/);
      expect(viVal.toLowerCase()).not.toContain('trợ lý');
      expect(enVal.toLowerCase()).not.toContain('assistant');
      expect(viVal).not.toContain('Crove');
      expect(enVal).not.toContain('Crove');
    }
  });
});
