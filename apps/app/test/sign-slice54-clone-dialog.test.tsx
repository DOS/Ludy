// SPDX-License-Identifier: AGPL-3.0-only
// Node SSR & unit tests for eSign Slice 54 (#8070):
//   - remapClonedFieldsForSignerSwap preserves coords, docId, options, pricingConfig, conditions, formulas
//   - validateCloneRecipients checks required name & email rules
//   - canSwapWithinSignerLimit guards the temporary +1 signer cap
//   - matchClonedSignerId maps original signers to cloned signer UUIDs deterministically
//   - CloneEnvelopeDialog SSR rendering (normal state & at-cap notice)
//   - EN/VI i18n parity and copy limits for sign.cloneDialog
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { SIGN_MAX_SIGNERS, type SignPricingTableConfig } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viCatalog } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import type { SignFieldRecord, SignSignerRecord } from '../src/lib/sign-api.ts';
import {
  canSwapWithinSignerLimit,
  matchClonedSignerId,
  remapClonedFieldsForSignerSwap,
  validateCloneRecipients,
  type CloneSignerOverride,
} from '../src/lib/sign-clone-remap.ts';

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
    clientForOrg: () => ({}),
    orglessClient: {},
    getCurrentOrg: () => 'acme',
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    isStepUpRequired: () => false,
    apiFetch: vi.fn(),
    fetchFile: vi.fn(),
    uploadFiles: vi.fn(),
  };
});

vi.mock('@ludy/ui/components/dialog', async () => {
  const { createElement } = await import('react');
  const wrap =
    (tag: string) =>
    ({ children, ...rest }: { children?: ReactNode | undefined } & Record<string, unknown>) =>
      createElement(
        tag,
        typeof rest['data-testid'] === 'string' ? { 'data-testid': rest['data-testid'] } : null,
        children,
      );
  return {
    Dialog: wrap('div'),
    DialogClose: wrap('button'),
    DialogContent: wrap('div'),
    DialogDescription: wrap('p'),
    DialogFooter: wrap('div'),
    DialogHeader: wrap('div'),
    DialogTitle: wrap('h2'),
  };
});

const { CloneEnvelopeDialog } = await import('../src/components/sign/clone-envelope-dialog.tsx');

function renderWithIntl(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  const qc = new QueryClient();
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

function makeSigner(overrides: Partial<SignSignerRecord> = {}): SignSignerRecord {
  return {
    id: '01900000-0000-7000-8000-000000005401',
    userId: null,
    routingOrder: 1,
    signerRole: 'signer',
    roleLabel: 'Bên A',
    name: 'Nguyen Van An',
    email: 'an@example.com',
    phone: '0900000001',
    deliveryMode: 'link',
    requireEmailOtp: false,
    status: 'signed',
    tokenLastRemindedAt: null,
    preExpiryRemindedAt: null,
    preExpiryRemindStatus: null,
    autoReminderCount: 0,
    lastAutoRemindedAt: null,
    viewedAt: '2026-12-08T09:00:00.000Z',
    signedAt: '2026-12-08T09:30:00.000Z',
    declinedAt: null,
    declineReason: null,
    otpVerifiedAt: null,
    signatureKind: 'draw',
    consentAcceptedAt: '2026-12-08T09:30:00.000Z',
    delegationCount: 0,
    delegatedFromName: null,
    delegatedFromEmail: null,
    delegationReason: null,
    createdAt: '2026-12-08T08:00:00.000Z',
    updatedAt: '2026-12-08T09:30:00.000Z',
    ...overrides,
  };
}

function makeField(overrides: Partial<SignFieldRecord> = {}): SignFieldRecord {
  return {
    id: '01900000-0000-7000-8000-000000005451',
    documentId: '01900000-0000-7000-8000-000000005499',
    signerId: '01900000-0000-7000-8000-000000005401',
    fieldKey: 'party_a_sig',
    fieldType: 'signature',
    pageNumber: 2,
    xNorm: 0.12,
    yNorm: 0.74,
    wNorm: 0.25,
    hNorm: 0.09,
    label: 'Chữ ký Bên A',
    required: true,
    proposedByAi: false,
    fontSizePt: 12,
    options: null,
    condition: null,
    formula: null,
    valueText: null,
    valueChecked: null,
    filledAt: null,
    createdAt: '2026-12-08T08:00:00.000Z',
    updatedAt: '2026-12-08T08:00:00.000Z',
    ...overrides,
  };
}

describe('eSign Slice 54 Clone Contract for New Counterparty (#8070)', () => {
  it('remaps fields for swapped signer while preserving all layout, options, pricing, condition, and formula properties', () => {
    const pricingConfig: SignPricingTableConfig = {
      currency: 'VND',
      vatRate: '10',
      packages: [
        {
          id: 'pkg_1',
          name: 'Gói triển khai',
          unitPrice: '5000000',
          defaultSelected: true,
        },
      ],
      addons: [],
    };

    const fields: SignFieldRecord[] = [
      makeField({
        id: 'f-1',
        signerId: 'old-signer-a',
        documentId: 'doc-1',
        fieldKey: 'pkg_choice',
        fieldType: 'radio',
        pageNumber: 1,
        xNorm: 0.1,
        yNorm: 0.2,
        wNorm: 0.3,
        hNorm: 0.08,
        label: 'Gói dịch vụ',
        options: ['Cơ bản', 'Nâng cao'],
        condition: { mode: 'all', rules: [{ fieldKey: 'has_addon', op: 'is_checked' }] },
      }),
      makeField({
        id: 'f-2',
        signerId: 'old-signer-a',
        documentId: 'doc-2',
        fieldKey: 'total_fee',
        fieldType: 'formula',
        pageNumber: 3,
        xNorm: 0.55,
        yNorm: 0.65,
        wNorm: 0.22,
        hNorm: 0.05,
        label: 'Tổng cộng',
        formula: { expression: 'qty * unit_price', decimals: 0, currency: 'VND' },
      }),
      makeField({
        id: 'f-3',
        signerId: 'old-signer-a',
        documentId: 'doc-2',
        fieldKey: 'quote_table',
        fieldType: 'pricing_table',
        pageNumber: 3,
        options: pricingConfig,
      }),
      makeField({
        id: 'f-4',
        signerId: 'other-signer-b',
        documentId: 'doc-1',
        fieldKey: 'party_b_sig',
        fieldType: 'signature',
        pageNumber: 4,
      }),
    ];

    const remapped = remapClonedFieldsForSignerSwap(fields, 'old-signer-a', 'new-signer-a');
    expect(remapped).toHaveLength(4);
    expect(remapped[0]).toMatchObject({
      signerId: 'new-signer-a',
      documentId: 'doc-1',
      fieldKey: 'pkg_choice',
      fieldType: 'radio',
      pageNumber: 1,
      xNorm: 0.1,
      yNorm: 0.2,
      wNorm: 0.3,
      hNorm: 0.08,
      label: 'Gói dịch vụ',
      required: true,
      proposedByAi: false,
      fontSizePt: 12,
      options: ['Cơ bản', 'Nâng cao'],
      condition: { mode: 'all', rules: [{ fieldKey: 'has_addon', op: 'is_checked' }] },
    });
    expect(remapped[1]).toMatchObject({
      signerId: 'new-signer-a',
      documentId: 'doc-2',
      fieldKey: 'total_fee',
      fieldType: 'formula',
      formula: { expression: 'qty * unit_price', decimals: 0, currency: 'VND' },
    });
    expect(remapped[2]).toMatchObject({
      signerId: 'new-signer-a',
      documentId: 'doc-2',
      fieldKey: 'quote_table',
      fieldType: 'pricing_table',
      options: pricingConfig,
    });
    expect(remapped[3]?.signerId).toBe('other-signer-b');

    // Second sequential swap preserves first swap
    const remappedTwice = remapClonedFieldsForSignerSwap(remapped, 'other-signer-b', 'new-signer-b');
    expect(remappedTwice[0]?.signerId).toBe('new-signer-a');
    expect(remappedTwice[3]?.signerId).toBe('new-signer-b');
  });

  it('validates clone recipient overrides for name and email/OTP requirements', () => {
    const signers = [
      { id: 's1' },
      { id: 's2' },
      { id: 's3' },
      { id: 's4' },
    ];
    const overrides: Record<string, CloneSignerOverride> = {
      s1: {
        signerId: 's1',
        replace: false,
        name: '',
        email: '',
        phone: '',
        deliveryMode: 'email',
        requireEmailOtp: true,
      },
      s2: {
        signerId: 's2',
        replace: true,
        name: '   ',
        email: '',
        phone: '',
        deliveryMode: 'email',
        requireEmailOtp: false,
      },
      s3: {
        signerId: 's3',
        replace: true,
        name: 'Tran Thi Bich',
        email: 'not-an-email',
        phone: '0912345678',
        deliveryMode: 'link',
        requireEmailOtp: false,
      },
      s4: {
        signerId: 's4',
        replace: true,
        name: 'Le Minh Tuan',
        email: '',
        phone: '0900000004',
        deliveryMode: 'link',
        requireEmailOtp: true,
      },
    };

    const issues = validateCloneRecipients(overrides, signers);
    expect(issues).toEqual([
      { signerId: 's2', field: 'name', code: 'name_required' },
      { signerId: 's2', field: 'email', code: 'email_required' },
      { signerId: 's3', field: 'email', code: 'email_invalid' },
      { signerId: 's4', field: 'email', code: 'email_required' },
    ]);

    const validIssues = validateCloneRecipients(
      {
        s2: {
          signerId: 's2',
          replace: true,
          name: 'Pham Van Cuong',
          email: 'cuong@example.com',
          phone: '',
          deliveryMode: 'email',
          requireEmailOtp: true,
        },
        s3: {
          signerId: 's3',
          replace: true,
          name: 'Hoang Thi Dung',
          email: '',
          phone: '0901234567',
          deliveryMode: 'link',
          requireEmailOtp: false,
        },
      },
      signers,
    );
    expect(validIssues).toEqual([]);
  });

  it('guards signer cap for 1-by-1 swap and matches cloned signers deterministically', () => {
    expect(canSwapWithinSignerLimit(0, SIGN_MAX_SIGNERS)).toBe(true);
    expect(canSwapWithinSignerLimit(SIGN_MAX_SIGNERS - 1, SIGN_MAX_SIGNERS)).toBe(true);
    expect(canSwapWithinSignerLimit(SIGN_MAX_SIGNERS, SIGN_MAX_SIGNERS)).toBe(false);
    expect(canSwapWithinSignerLimit(SIGN_MAX_SIGNERS + 1, SIGN_MAX_SIGNERS)).toBe(false);
    expect(canSwapWithinSignerLimit(-1, SIGN_MAX_SIGNERS)).toBe(false);

    const orig = [
      { id: 'orig-2', routingOrder: 2 },
      { id: 'orig-1', routingOrder: 1 },
    ];
    const cloned = [
      { id: 'clone-1', routingOrder: 1 },
      { id: 'clone-2', routingOrder: 2 },
    ];
    expect(matchClonedSignerId(orig, cloned, 'orig-1')).toBe('clone-1');
    expect(matchClonedSignerId(orig, cloned, 'orig-2')).toBe('clone-2');
    expect(matchClonedSignerId(orig, cloned, 'missing')).toBeNull();

    // Parallel signers sharing routingOrder: 1 returned in reversed UUID order
    // must still match by copied identity tuple rather than array position.
    const parallelOrig = [
      {
        id: 'orig-alpha',
        routingOrder: 1,
        signerRole: 'signer',
        name: 'Nguyen Van An',
        email: 'an@example.com',
        phone: '0900000001',
      },
      {
        id: 'orig-beta',
        routingOrder: 1,
        signerRole: 'signer',
        name: 'Tran Thi Bich',
        email: 'bich@example.com',
        phone: '0900000002',
      },
    ];
    const parallelClonedReversed = [
      {
        id: 'clone-beta',
        routingOrder: 1,
        signerRole: 'signer',
        name: 'Tran Thi Bich',
        email: 'bich@example.com',
        phone: '0900000002',
      },
      {
        id: 'clone-alpha',
        routingOrder: 1,
        signerRole: 'signer',
        name: 'Nguyen Van An',
        email: 'an@example.com',
        phone: '0900000001',
      },
    ];
    const used = new Set<string>();
    const matchAlpha = matchClonedSignerId(parallelOrig, parallelClonedReversed, 'orig-alpha', used);
    expect(matchAlpha).toBe('clone-alpha');
    if (matchAlpha) used.add(matchAlpha);
    const matchBeta = matchClonedSignerId(parallelOrig, parallelClonedReversed, 'orig-beta', used);
    expect(matchBeta).toBe('clone-beta');
  });

  it('renders CloneEnvelopeDialog with title, document/field counts, and signer controls', () => {
    const signerA = makeSigner({ id: 'signer-a', name: 'Nguyen Van An', roleLabel: 'Bên A' });
    const signerB = makeSigner({
      id: 'signer-b',
      routingOrder: 2,
      name: 'Cong ty ABC',
      email: 'abc@example.com',
      roleLabel: 'Bên B',
    });
    const fields = [
      makeField({ id: 'f1', signerId: 'signer-a' }),
      makeField({ id: 'f2', signerId: 'signer-b' }),
      makeField({ id: 'f3', signerId: 'signer-b' }),
    ];

    const html = renderWithIntl(
      <CloneEnvelopeDialog
        open
        onOpenChange={() => {}}
        envelopeId="01900000-0000-7000-8000-000000005400"
        envelopeTitle="Hợp đồng dịch vụ 2026"
        canDuplicate
        documentCount={2}
        signers={[signerA, signerB]}
        fields={fields}
        directoryOptions={[
          { key: 'crm:1', name: 'Cong ty XYZ', email: 'xyz@example.com', phone: '0900000005', source: 'crm' },
        ]}
        onCompleted={() => {}}
      />,
      'vi',
    );

    expect(html).toContain('data-testid="sign-clone-envelope-dialog"');
    expect(html).toContain('data-testid="sign-clone-title-input"');
    expect(html).toContain('Hợp đồng dịch vụ 2026 (bản sao)');
    expect(html).toContain('2 tài liệu');
    expect(html).toContain('3 ô ký được giữ nguyên');
    expect(html).toContain('data-testid="sign-clone-signer-row-signer-a"');
    expect(html).toContain('data-testid="sign-clone-keep-signer-a"');
    expect(html).toContain('data-testid="sign-clone-replace-signer-b"');
    expect(html).toContain('Giữ nguyên người ký');
    expect(html).toContain('Đổi người nhận mới');
    expect(html).not.toContain('data-testid="sign-clone-signer-limit-notice"');
  });

  it('shows signer limit notice when envelope is already at SIGN_MAX_SIGNERS', () => {
    const maxedSigners = Array.from({ length: SIGN_MAX_SIGNERS }, (_, idx) =>
      makeSigner({
        id: `signer-${idx + 1}`,
        routingOrder: idx + 1,
        name: `Signer ${idx + 1}`,
      }),
    );

    const html = renderWithIntl(
      <CloneEnvelopeDialog
        open
        onOpenChange={() => {}}
        envelopeId="01900000-0000-7000-8000-000000005400"
        envelopeTitle="Max Signers Contract"
        canDuplicate
        documentCount={1}
        signers={maxedSigners}
        fields={[]}
        onCompleted={() => {}}
      />,
      'en',
    );

    expect(html).toContain('data-testid="sign-clone-signer-limit-notice"');
    expect(html).toContain(String(SIGN_MAX_SIGNERS));
  });

  it('keeps strict VI/EN i18n parity, <= 140 chars, and no em/en dashes in sign.cloneDialog', () => {
    const viObj = viCatalog.sign.cloneDialog as Record<string, string>;
    const enObj = en.sign.cloneDialog as Record<string, string>;

    const viKeys = Object.keys(viObj).sort();
    const enKeys = Object.keys(enObj).sort();
    expect(viKeys).toEqual(enKeys);
    expect(viKeys.length).toBeGreaterThanOrEqual(20);

    for (const key of viKeys) {
      const viVal = viObj[key] ?? '';
      const enVal = enObj[key] ?? '';
      expect(viVal.length, `vi.${key} non-empty`).toBeGreaterThan(0);
      expect(enVal.length, `en.${key} non-empty`).toBeGreaterThan(0);
      expect(viVal.length, `vi.${key} <= 140`).toBeLessThanOrEqual(140);
      expect(enVal.length, `en.${key} <= 140`).toBeLessThanOrEqual(140);
      expect(viVal, `vi.${key} no em/en dash`).not.toMatch(/[—–]/);
      expect(enVal, `en.${key} no em/en dash`).not.toMatch(/[—–]/);
    }
  });
});
