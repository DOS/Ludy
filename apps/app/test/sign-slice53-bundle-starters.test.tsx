// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Slice 53 (#8069): 1-click multi-file Vietnamese SME contract bundle starters.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';
import {
  SIGN_BUNDLE_MAX_BYTES,
  SIGN_STARTER_BUNDLES,
  SIGN_STARTER_BUNDLE_IDS,
  buildBundleDocDraftVariables,
  buildBundleDraftEnvelopeFields,
  buildBundleTemplateFields,
  buildBundleTemplateRoles,
  validateBundleTotalBytes,
} from '../src/lib/sign-starter-bundles.ts';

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
    queryClient: new QC(),
    client: {},
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
    apiFetch: vi.fn(),
    fetchFile: vi.fn(),
    uploadFiles: vi.fn(),
  };
});

const { SignBundleStarterGallery } = await import('../src/components/sign/sign-bundle-starter-gallery.tsx');

function renderGallery(locale: 'vi' | 'en', props: Parameters<typeof SignBundleStarterGallery>[0] = {}) {
  const qc = new QueryClient();
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        <SignBundleStarterGallery {...props} />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('sign-starter-bundles catalog & pure builders (Slice 53)', () => {
  it('defines the 5 expected Vietnamese SME multi-file bundles', () => {
    expect(SIGN_STARTER_BUNDLES.map((b) => b.id)).toEqual([...SIGN_STARTER_BUNDLE_IDS]);
    const byId = new Map(SIGN_STARTER_BUNDLES.map((b) => [b.id, b]));

    expect(byId.get('service_nda')?.documents.map((d) => d.kind)).toEqual(['service_agreement', 'nda_mutual']);
    expect(byId.get('project_full_pack')?.documents.map((d) => d.kind)).toEqual([
      'service_agreement',
      'acceptance_minutes',
      'liquidation_minutes',
    ]);
    expect(byId.get('office_lease_handover')?.documents.map((d) => d.kind)).toEqual([
      'office_house_lease',
      'acceptance_minutes',
    ]);
    expect(byId.get('freelancer_nda')?.documents.map((d) => d.kind)).toEqual(['freelancer_contract', 'nda_mutual']);
    expect(byId.get('goods_acceptance')?.documents.map((d) => d.kind)).toEqual([
      'goods_purchase',
      'acceptance_minutes',
    ]);

    for (const bundle of SIGN_STARTER_BUNDLES) {
      expect(bundle.defaultRolesCount).toBe(2);
      expect(bundle.defaultFieldsCount).toBe(bundle.documents.length * 6);
    }
  });

  it('builds valid draft variables and 2-party template roles', () => {
    const bundle = SIGN_STARTER_BUNDLES[0]!;
    const vars = buildBundleDocDraftVariables(bundle.documents[0]!, {
      orgName: 'Công ty TNHH Minh Phát',
      isVi: true,
      effectiveDate: '2026-12-11',
    });
    expect(vars.templateKind).toBe('service_agreement');
    expect(vars.partyA.name).toBe('Công ty TNHH Minh Phát');
    expect(vars.effectiveDate).toBe('2026-12-11');
    expect(vars.currency).toBe('VND');
    expect(vars.scopeSummary.length).toBeGreaterThan(10);

    const rolesVi = buildBundleTemplateRoles(bundle, true);
    expect(rolesVi).toHaveLength(2);
    expect(rolesVi.map((r) => r.roleKey)).toEqual(['party_a', 'party_b']);
    expect(rolesVi.map((r) => r.routingOrder)).toEqual([1, 2]);
  });

  it('builds pre-placed template fields across multi-doc indices with valid normalized coordinates', () => {
    const fields = buildBundleTemplateFields(
      [
        { docIndex: 1, pageNumber: 2 },
        { docIndex: 2, pageNumber: 1 },
        { docIndex: 3, pageNumber: 3 },
      ],
      true,
    );

    expect(fields).toHaveLength(18);
    expect(new Set(fields.map((f) => f.fieldKey)).size).toBe(18);
    expect(fields.filter((f) => f.docIndex === 1).every((f) => f.pageNumber === 2)).toBe(true);
    expect(fields.filter((f) => f.docIndex === 2).every((f) => f.pageNumber === 1)).toBe(true);
    expect(fields.filter((f) => f.docIndex === 3).every((f) => f.pageNumber === 3)).toBe(true);

    for (const field of fields) {
      expect(field.xNorm).toBeGreaterThanOrEqual(0);
      expect(field.yNorm).toBeGreaterThanOrEqual(0);
      expect(field.xNorm + field.wNorm).toBeLessThanOrEqual(1);
      expect(field.yNorm + field.hNorm).toBeLessThanOrEqual(1);
      expect(['signature', 'date', 'text']).toContain(field.fieldType);
      expect(field.required).toBe(true);
    }
  });

  it('builds draft envelope fields mapped to uploaded documentIds and signerIds', () => {
    const fields = buildBundleDraftEnvelopeFields(
      [
        { documentId: null, docIndex: 1, pageNumber: 1 },
        { documentId: 'doc-2-uuid', docIndex: 2, pageNumber: 2 },
      ],
      { partyASignerId: 'signer-a', partyBSignerId: 'signer-b' },
      false,
    );

    expect(fields).toHaveLength(12);
    expect(fields.filter((f) => f.documentId === null)).toHaveLength(6);
    expect(fields.filter((f) => f.documentId === 'doc-2-uuid')).toHaveLength(6);
    expect(fields.filter((f) => f.signerId === 'signer-a')).toHaveLength(6);
    expect(fields.filter((f) => f.signerId === 'signer-b')).toHaveLength(6);
    expect(fields.every((f) => f.proposedByAi === false)).toBe(true);
  });

  it('enforces the 25 MiB signing packet total-size cap', () => {
    expect(SIGN_BUNDLE_MAX_BYTES).toBe(25 * 1024 * 1024);
    expect(validateBundleTotalBytes([10 * 1024 * 1024, 15 * 1024 * 1024])).toEqual({
      ok: true,
      totalBytes: 25 * 1024 * 1024,
    });
    expect(validateBundleTotalBytes([10 * 1024 * 1024, 15 * 1024 * 1024 + 1])).toEqual({
      ok: false,
      totalBytes: 25 * 1024 * 1024 + 1,
      maxBytes: 25 * 1024 * 1024,
    });
    expect(validateBundleTotalBytes([-1])).toMatchObject({ ok: false });
  });
});

describe('SignBundleStarterGallery component & i18n parity', () => {
  it('renders all 5 bundle cards with file pills and both 1-click actions for writers', () => {
    const html = renderGallery('vi', { canWrite: true });
    expect(html).toContain('data-testid="sign-bundle-starter-gallery"');
    for (const bundle of SIGN_STARTER_BUNDLES) {
      expect(html).toContain(`data-testid="bundle-starter-card-${bundle.id}"`);
      expect(html).toContain(`data-testid="bundle-starter-files-${bundle.id}"`);
      expect(html).toContain(`data-testid="bundle-create-template-${bundle.id}"`);
      expect(html).toContain(`data-testid="bundle-create-draft-${bundle.id}"`);
    }
    expect(html).toContain('Tạo mẫu bộ hồ sơ');
    expect(html).toContain('Tạo bản nháp gửi ngay');
    expect(html).toContain('max-md:min-h-11');
  });

  it('hides writer action buttons for read-only users and supports collapsed mode', () => {
    const readonlyHtml = renderGallery('en', { canWrite: false });
    expect(readonlyHtml).toContain('Service Agreement + Mutual NDA');
    expect(readonlyHtml).not.toContain('bundle-create-template-service_nda');
    expect(readonlyHtml).not.toContain('bundle-create-draft-service_nda');

    const collapsedHtml = renderGallery('vi', { collapsible: true, defaultExpanded: false });
    expect(collapsedHtml).toContain('data-testid="sign-bundle-starter-gallery-toggle"');
    expect(collapsedHtml).not.toContain('data-testid="bundle-starter-card-service_nda"');
  });

  it('maintains strict VI/EN i18n parity and copy guardrails for sign.bundleStarters', () => {
    const viCatalog = catalog('vi') as { sign: { bundleStarters: Record<string, string> } };
    const enCatalog = catalog('en') as { sign: { bundleStarters: Record<string, string> } };
    const viKeys = Object.keys(viCatalog.sign.bundleStarters).sort();
    const enKeys = Object.keys(enCatalog.sign.bundleStarters).sort();

    expect(viKeys).toEqual(enKeys);
    expect(viKeys.length).toBeGreaterThanOrEqual(10);

    for (const key of viKeys) {
      const viVal = viCatalog.sign.bundleStarters[key]!;
      const enVal = enCatalog.sign.bundleStarters[key]!;
      expect(viVal.trim().length).toBeGreaterThan(0);
      expect(enVal.trim().length).toBeGreaterThan(0);
      expect(viVal.length).toBeLessThanOrEqual(140);
      expect(enVal.length).toBeLessThanOrEqual(140);
      expect(viVal).not.toMatch(/[\u2013\u2014]/);
      expect(enVal).not.toMatch(/[\u2013\u2014]/);
    }
  });
});
