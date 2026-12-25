// SPDX-License-Identifier: AGPL-3.0-only
// Unit, SSR, and org/session scope-fencing tests for Wave 47B Slice 155 (#12731):
// 1-Click Clone Envelope for New Counterparty (Fresh Signers).
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viCatalog } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import type { SignFieldRecord, SignSignerRecord } from '../src/lib/sign-api.ts';

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  return {
    orpc: {},
    queryClient: new QC(),
    client: {},
    clientForOrg: () => ({}),
    orglessClient: {},
    getCurrentOrg: () => 'org-a',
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
    Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
      open ? createElement('div', null, children) : null,
    DialogClose: wrap('button'),
    DialogContent: wrap('div'),
    DialogDescription: wrap('p'),
    DialogFooter: wrap('div'),
    DialogHeader: wrap('div'),
    DialogTitle: wrap('h2'),
  };
});

const {
  CloneForCounterpartyModal,
  buildFreshCounterpartyDefaultTitle,
  buildFreshCounterpartyRoleLabel,
  executeCloneForCounterparty,
  isCloneForCounterpartyEligible,
  selectDefaultCounterpartySignerId,
  validateCloneCounterpartyForm,
} = await import('../src/components/sign/clone-for-counterparty-modal.tsx');

const SAMPLE_SIGNERS: readonly SignSignerRecord[] = [
  {
    id: 'sig-a',
    routingOrder: 1,
    signerRole: 'signer',
    roleLabel: 'Bên A (MST 0100109106)',
    name: 'Nguyễn Văn An',
    email: 'an@example.com',
    phone: '0901111111',
    deliveryMode: 'email',
    requireEmailOtp: false,
    status: 'signed',
  } as SignSignerRecord,
  {
    id: 'sig-b',
    routingOrder: 2,
    signerRole: 'signer',
    roleLabel: 'Bên B (MST 0312345678)',
    name: 'Trần Thị Cũ',
    email: 'cu@example.com',
    phone: '0909999999',
    deliveryMode: 'email',
    requireEmailOtp: false,
    status: 'signed',
  } as SignSignerRecord,
];

const SAMPLE_FIELDS: readonly SignFieldRecord[] = [
  {
    id: 'f-1',
    documentId: 'doc-1',
    signerId: 'sig-a',
    fieldType: 'signature',
    pageNumber: 1,
    xNorm: 0.1,
    yNorm: 0.7,
    wNorm: 0.2,
    hNorm: 0.08,
    label: 'Chữ ký Bên A',
    required: true,
    proposedByAi: false,
  } as SignFieldRecord,
  {
    id: 'f-2',
    documentId: 'doc-1',
    signerId: 'sig-b',
    fieldType: 'signature',
    pageNumber: 1,
    xNorm: 0.6,
    yNorm: 0.7,
    wNorm: 0.2,
    hNorm: 0.08,
    label: 'Chữ ký Bên B',
    required: true,
    proposedByAi: false,
  } as SignFieldRecord,
];

function renderWithIntl(node: ReactNode, locale: 'vi' | 'en'): string {
  return renderToStaticMarkup(
    <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
      {node}
    </IntlProvider>,
  );
}

describe('Wave 47B (#12731) CloneForCounterpartyModal helpers', () => {
  it('checks eligibility strictly for sent, in_progress, and completed envelopes', () => {
    expect(isCloneForCounterpartyEligible({ status: 'completed', canDuplicate: true })).toBe(true);
    expect(isCloneForCounterpartyEligible({ status: 'sent', canDuplicate: true })).toBe(true);
    expect(isCloneForCounterpartyEligible({ status: 'in_progress', canDuplicate: true })).toBe(true);
    expect(isCloneForCounterpartyEligible({ status: 'draft', canDuplicate: true })).toBe(false);
    expect(isCloneForCounterpartyEligible({ status: 'voided', canDuplicate: true })).toBe(false);
    expect(isCloneForCounterpartyEligible({ status: 'completed', canDuplicate: false })).toBe(false);
  });

  it('selects Party B / counterparty signer by default and falls back cleanly', () => {
    expect(selectDefaultCounterpartySignerId(SAMPLE_SIGNERS)).toBe('sig-b');
    expect(
      selectDefaultCounterpartySignerId([
        { id: 'sig-1', signerRole: 'signer', roleLabel: 'Đối tác', routingOrder: 1 },
        { id: 'sig-2', signerRole: 'signer', roleLabel: 'Đại diện công ty', routingOrder: 2 },
      ]),
    ).toBe('sig-1');
    expect(selectDefaultCounterpartySignerId([SAMPLE_SIGNERS[0]!])).toBe('sig-a');
    expect(selectDefaultCounterpartySignerId([])).toBeNull();
  });

  it('strips old counterparty MST (including hand-typed variants) from role label so previous MST never leaks', () => {
    expect(buildFreshCounterpartyRoleLabel('Bên B (MST 0312345678)', '')).toBe('Bên B');
    expect(buildFreshCounterpartyRoleLabel('Bên B - MST: 0312345678', '')).toBe('Bên B');
    expect(buildFreshCounterpartyRoleLabel('Bên B (Mã số thuế 0312345678)', '')).toBe('Bên B');
    expect(buildFreshCounterpartyRoleLabel('Bên B (MST 079090001234)', '0123456787')).toBe(
      'Bên B (MST 0123456787)',
    );
    expect(buildFreshCounterpartyRoleLabel('Bên B - MST: 0312 345 678', '0123456787')).toBe(
      'Bên B (MST 0123456787)',
    );
    expect(buildFreshCounterpartyRoleLabel('Bên B (MST: 0312345678-001)', '0123456787')).toBe(
      'Bên B (MST 0123456787)',
    );
    expect(buildFreshCounterpartyRoleLabel('MST: 0312345678', '')).toBeUndefined();
    expect(buildFreshCounterpartyRoleLabel('MST 0312345678', '')).toBeUndefined();
    expect(buildFreshCounterpartyRoleLabel('Bên B (MST 0312345678)', '0123456787-001')).toBe(
      'Bên B (MST 0123456787-001)',
    );
    expect(buildFreshCounterpartyRoleLabel(null, '0123456787')).toBe('MST 0123456787');
  });

  it('neutralizes template tags and em dashes in fresh default titles', () => {
    const title = buildFreshCounterpartyDefaultTitle(
      'Hợp đồng {{signature, r1}} \u2014 Dịch vụ',
      'Công ty ABC',
      'vi',
    );
    expect(title).toContain('Công ty ABC');
    expect(title).not.toContain('{{');
    expect(title).not.toContain('\u2014');

    expect(buildFreshCounterpartyDefaultTitle('Service Agreement', '', 'en')).toBe(
      'Service Agreement (new counterparty)',
    );
  });

  it('validates counterparty name, email, and Vietnam MST (rejecting 12-digit personal CCCD)', () => {
    const missing = validateCloneCounterpartyForm(
      { title: '', name: '', email: '', phone: '', mst: '', deliveryMode: 'email' },
      { requireCounterparty: true },
    );
    expect(missing.valid).toBe(false);
    expect(missing.titleError).toBe('title_required');
    expect(missing.nameError).toBe('name_required');
    expect(missing.emailError).toBe('email_required');

    const personalCccd = validateCloneCounterpartyForm(
      {
        title: 'HĐ mới',
        name: 'Lê Minh Mới',
        email: 'moi@example.com',
        phone: '',
        mst: '079090001234',
        deliveryMode: 'email',
      },
      { requireCounterparty: true },
    );
    expect(personalCccd.valid).toBe(false);
    expect(personalCccd.mstError).toBe('individual_not_allowed');

    const validBranch = validateCloneCounterpartyForm(
      {
        title: 'HĐ mới',
        name: 'Lê Minh Mới',
        email: 'moi@example.com',
        phone: '0902222222',
        mst: '0123456787001',
        deliveryMode: 'email',
      },
      { requireCounterparty: true },
    );
    expect(validBranch.valid).toBe(true);
    expect(validBranch.normalizedMst).toBe('0123456787-001');
    expect(validBranch.phoneError).toBeNull();

    const shortPhone = validateCloneCounterpartyForm(
      {
        title: 'HĐ mới',
        name: 'Lê Minh Mới',
        email: 'moi@example.com',
        phone: '12345',
        mst: '',
        deliveryMode: 'email',
      },
      { requireCounterparty: true },
    );
    expect(shortPhone.valid).toBe(false);
    expect(shortPhone.phoneError).toBe('phone_invalid');

    const longPhone = validateCloneCounterpartyForm(
      {
        title: 'HĐ mới',
        name: 'Lê Minh Mới',
        email: 'moi@example.com',
        phone: '0'.repeat(33),
        mst: '',
        deliveryMode: 'email',
      },
      { requireCounterparty: true },
    );
    expect(longPhone.valid).toBe(false);
    expect(longPhone.phoneError).toBe('phone_invalid');

    const invalidEmail = validateCloneCounterpartyForm(
      {
        title: 'HĐ mới',
        name: 'Lê Minh Mới',
        email: 'a..b@example.com',
        phone: '',
        mst: '',
        deliveryMode: 'email',
      },
      { requireCounterparty: true },
    );
    expect(invalidEmail.valid).toBe(false);
    expect(invalidEmail.emailError).toBe('email_invalid');

    const unicodeLocalEmail = validateCloneCounterpartyForm(
      {
        title: 'HĐ mới',
        name: 'Lê Minh Mới',
        email: 'tên@example.com',
        phone: '',
        mst: '',
        deliveryMode: 'email',
      },
      { requireCounterparty: true },
    );
    expect(unicodeLocalEmail.valid).toBe(false);
    expect(unicodeLocalEmail.emailError).toBe('email_invalid');

    const boundaryPhone = validateCloneCounterpartyForm(
      {
        title: 'HĐ mới',
        name: 'Lê Minh Mới',
        email: 'moi@example.com',
        phone: '0'.repeat(32),
        mst: '',
        deliveryMode: 'email',
      },
      { requireCounterparty: true },
    );
    expect(boundaryPhone.valid).toBe(true);
    expect(boundaryPhone.phoneError).toBeNull();
  });
});

describe('Wave 47B (#12731) executeCloneForCounterparty org/session scope safety', () => {
  const clonedSigners: readonly SignSignerRecord[] = [
    { ...SAMPLE_SIGNERS[0]!, id: 'cloned-sig-a' },
    { ...SAMPLE_SIGNERS[1]!, id: 'cloned-sig-b' },
  ];
  const clonedFields = [
    {
      ...SAMPLE_FIELDS[0]!,
      signerId: 'cloned-sig-a',
      validation: { kind: 'vn_tax_id' as const },
    },
    {
      ...SAMPLE_FIELDS[1]!,
      signerId: 'cloned-sig-b',
      validation: { kind: 'email' as const },
    },
  ];

  it('clones and swaps counterparty without leaking old counterparty name, email, phone, or MST', async () => {
    const duplicateEnvelope = vi.fn().mockResolvedValue({ envelopeId: 'env-new' });
    const getEnvelope = vi.fn().mockResolvedValue({ signers: clonedSigners, fields: clonedFields });
    const addSigner = vi.fn().mockResolvedValue({ signerId: 'new-sig-b' });
    const setFields = vi.fn().mockResolvedValue({});
    const removeSigner = vi.fn().mockResolvedValue({});

    const result = await executeCloneForCounterparty({
      sourceEnvelopeId: 'env-old',
      newTitle: 'Hợp đồng dịch vụ - Công ty Mới',
      sourceSigners: SAMPLE_SIGNERS,
      targetSignerId: 'sig-b',
      canSwap: true,
      counterparty: {
        name: 'Lê Minh Mới',
        email: 'moi@example.com',
        phone: '0902222222',
        mst: '0123456787-001',
        deliveryMode: 'email',
      },
      pinnedOrgSlug: 'org-a',
      requestGen: 1,
      getActiveOrg: () => 'org-a',
      getOpenGen: () => 1,
      isMounted: () => true,
      readSessionId: async () => 'sess-1',
      duplicateEnvelope,
      getEnvelope,
      addSigner,
      setFields,
      removeSigner,
    });

    expect(result).toEqual({
      cancelled: false,
      envelopeId: 'env-new',
      swapped: true,
      partialWarning: false,
    });

    expect(duplicateEnvelope).toHaveBeenCalledWith(
      { envelopeId: 'env-old', title: 'Hợp đồng dịch vụ - Công ty Mới' },
      'org-a',
      'sess-1',
    );
    expect(addSigner).toHaveBeenCalledWith(
      expect.objectContaining({
        envelopeId: 'env-new',
        routingOrder: 2,
        signerRole: 'signer',
        roleLabel: 'Bên B (MST 0123456787-001)',
        name: 'Lê Minh Mới',
        email: 'moi@example.com',
        phone: '0902222222',
        deliveryMode: 'email',
      }),
      'org-a',
      'sess-1',
    );
    const addedPayload = JSON.stringify(addSigner.mock.calls[0]?.[0] ?? {});
    expect(addedPayload).not.toContain('Trần Thị Cũ');
    expect(addedPayload).not.toContain('cu@example.com');
    expect(addedPayload).not.toContain('0312345678');

    expect(setFields).toHaveBeenCalledWith(
      'env-new',
      expect.arrayContaining([
        expect.objectContaining({ signerId: 'cloned-sig-a', validation: { kind: 'vn_tax_id' } }),
        expect.objectContaining({ signerId: 'new-sig-b', validation: { kind: 'email' } }),
      ]),
      'org-a',
      'sess-1',
    );
    expect(removeSigner).toHaveBeenCalledWith('env-new', 'cloned-sig-b', undefined, 'org-a', 'sess-1');
  });

  it('resumes from an already-created draft without duplicating again on retry', async () => {
    const duplicateEnvelope = vi.fn();
    const getEnvelope = vi.fn().mockResolvedValue({ signers: clonedSigners, fields: clonedFields });
    const addSigner = vi.fn().mockResolvedValue({ signerId: 'new-sig-b' });
    const setFields = vi.fn().mockResolvedValue({});
    const removeSigner = vi.fn().mockResolvedValue({});

    const result = await executeCloneForCounterparty({
      sourceEnvelopeId: 'env-old',
      resumeDraftEnvelopeId: 'env-already-duplicated',
      newTitle: 'Hợp đồng mới',
      sourceSigners: SAMPLE_SIGNERS,
      targetSignerId: 'sig-b',
      canSwap: true,
      counterparty: {
        name: 'Lê Minh Mới',
        email: 'moi@example.com',
        phone: '0902222222',
        mst: '',
        deliveryMode: 'email',
      },
      pinnedOrgSlug: 'org-a',
      requestGen: 4,
      getActiveOrg: () => 'org-a',
      getOpenGen: () => 4,
      isMounted: () => true,
      readSessionId: async () => 'sess-2',
      duplicateEnvelope,
      getEnvelope,
      addSigner,
      setFields,
      removeSigner,
    });

    expect(duplicateEnvelope).not.toHaveBeenCalled();
    expect(result).toEqual({
      cancelled: false,
      envelopeId: 'env-already-duplicated',
      swapped: true,
      partialWarning: false,
    });
  });

  it('returns partialWarning (no blind duplicate addSigner retry) if session changes after addSigner', async () => {
    let sessionId: string | null = 'sess-1';
    const duplicateEnvelope = vi.fn().mockResolvedValue({ envelopeId: 'env-new' });
    const getEnvelope = vi.fn().mockResolvedValue({ signers: clonedSigners, fields: clonedFields });
    const addSigner = vi.fn().mockImplementation(async () => {
      sessionId = 'sess-2';
      return { signerId: 'new-sig-b' };
    });
    const setFields = vi.fn();
    const removeSigner = vi.fn();

    const result = await executeCloneForCounterparty({
      sourceEnvelopeId: 'env-old',
      newTitle: 'Hợp đồng mới',
      sourceSigners: SAMPLE_SIGNERS,
      targetSignerId: 'sig-b',
      canSwap: true,
      counterparty: {
        name: 'Lê Minh Mới',
        email: 'moi@example.com',
        phone: '',
        mst: '',
        deliveryMode: 'email',
      },
      pinnedOrgSlug: 'org-a',
      requestGen: 5,
      getActiveOrg: () => 'org-a',
      getOpenGen: () => 5,
      isMounted: () => true,
      readSessionId: async () => sessionId,
      duplicateEnvelope,
      getEnvelope,
      addSigner,
      setFields,
      removeSigner,
    });

    expect(result).toEqual({
      cancelled: false,
      envelopeId: 'env-new',
      swapped: false,
      partialWarning: true,
    });
    expect(setFields).not.toHaveBeenCalled();
    expect(removeSigner).not.toHaveBeenCalled();
  });

  it('returns partialWarning if session changes after setFields before removeSigner', async () => {
    let sessionId: string | null = 'sess-1';
    const duplicateEnvelope = vi.fn().mockResolvedValue({ envelopeId: 'env-new' });
    const getEnvelope = vi.fn().mockResolvedValue({ signers: clonedSigners, fields: clonedFields });
    const addSigner = vi.fn().mockResolvedValue({ signerId: 'new-sig-b' });
    const setFields = vi.fn().mockImplementation(async () => {
      sessionId = 'sess-2';
      return {};
    });
    const removeSigner = vi.fn();

    const result = await executeCloneForCounterparty({
      sourceEnvelopeId: 'env-old',
      newTitle: 'Hợp đồng mới',
      sourceSigners: SAMPLE_SIGNERS,
      targetSignerId: 'sig-b',
      canSwap: true,
      counterparty: {
        name: 'Lê Minh Mới',
        email: 'moi@example.com',
        phone: '',
        mst: '',
        deliveryMode: 'email',
      },
      pinnedOrgSlug: 'org-a',
      requestGen: 6,
      getActiveOrg: () => 'org-a',
      getOpenGen: () => 6,
      isMounted: () => true,
      readSessionId: async () => sessionId,
      duplicateEnvelope,
      getEnvelope,
      addSigner,
      setFields,
      removeSigner,
    });

    expect(result).toEqual({
      cancelled: false,
      envelopeId: 'env-new',
      swapped: false,
      partialWarning: true,
    });
    expect(setFields).toHaveBeenCalledTimes(1);
    expect(removeSigner).not.toHaveBeenCalled();
  });

  it('aborts before getEnvelope/addSigner/setFields/removeSigner when active org switches mid-duplicate', async () => {
    let activeOrg: string | null = 'org-a';
    const duplicateEnvelope = vi.fn().mockImplementation(async () => {
      activeOrg = 'org-b';
      return { envelopeId: 'env-new' };
    });
    const getEnvelope = vi.fn();
    const addSigner = vi.fn();
    const setFields = vi.fn();
    const removeSigner = vi.fn();

    const result = await executeCloneForCounterparty({
      sourceEnvelopeId: 'env-old',
      newTitle: 'Hợp đồng mới',
      sourceSigners: SAMPLE_SIGNERS,
      targetSignerId: 'sig-b',
      canSwap: true,
      counterparty: {
        name: 'Lê Minh Mới',
        email: 'moi@example.com',
        phone: '',
        mst: '',
        deliveryMode: 'email',
      },
      pinnedOrgSlug: 'org-a',
      requestGen: 1,
      getActiveOrg: () => activeOrg,
      getOpenGen: () => 1,
      isMounted: () => true,
      readSessionId: async () => 'sess-1',
      duplicateEnvelope,
      getEnvelope,
      addSigner,
      setFields,
      removeSigner,
    });

    expect(result).toEqual({ cancelled: true });
    expect(getEnvelope).not.toHaveBeenCalled();
    expect(addSigner).not.toHaveBeenCalled();
    expect(setFields).not.toHaveBeenCalled();
    expect(removeSigner).not.toHaveBeenCalled();
  });

  it('aborts mid-swap before setFields and removeSigner when org switches during addSigner', async () => {
    let activeOrg: string | null = 'org-a';
    const duplicateEnvelope = vi.fn().mockResolvedValue({ envelopeId: 'env-new' });
    const getEnvelope = vi.fn().mockResolvedValue({ signers: clonedSigners, fields: clonedFields });
    const addSigner = vi.fn().mockImplementation(async () => {
      activeOrg = 'org-b';
      return { signerId: 'new-sig-b' };
    });
    const setFields = vi.fn();
    const removeSigner = vi.fn();

    const result = await executeCloneForCounterparty({
      sourceEnvelopeId: 'env-old',
      newTitle: 'Hợp đồng mới',
      sourceSigners: SAMPLE_SIGNERS,
      targetSignerId: 'sig-b',
      canSwap: true,
      counterparty: {
        name: 'Lê Minh Mới',
        email: 'moi@example.com',
        phone: '',
        mst: '',
        deliveryMode: 'email',
      },
      pinnedOrgSlug: 'org-a',
      requestGen: 2,
      getActiveOrg: () => activeOrg,
      getOpenGen: () => 2,
      isMounted: () => true,
      readSessionId: async () => 'sess-1',
      duplicateEnvelope,
      getEnvelope,
      addSigner,
      setFields,
      removeSigner,
    });

    expect(result).toEqual({ cancelled: true });
    expect(setFields).not.toHaveBeenCalled();
    expect(removeSigner).not.toHaveBeenCalled();
  });

  it('throws SignSessionMismatchError and halts writes when auth session changes mid-flight', async () => {
    let sessionId: string | null = 'sess-1';
    const duplicateEnvelope = vi.fn().mockImplementation(async () => {
      sessionId = 'sess-2';
      return { envelopeId: 'env-new' };
    });
    const getEnvelope = vi.fn();
    const addSigner = vi.fn();
    const setFields = vi.fn();
    const removeSigner = vi.fn();

    await expect(
      executeCloneForCounterparty({
        sourceEnvelopeId: 'env-old',
        newTitle: 'Hợp đồng mới',
        sourceSigners: SAMPLE_SIGNERS,
        targetSignerId: 'sig-b',
        canSwap: true,
        counterparty: {
          name: 'Lê Minh Mới',
          email: 'moi@example.com',
          phone: '',
          mst: '',
          deliveryMode: 'email',
        },
        pinnedOrgSlug: 'org-a',
        requestGen: 3,
        getActiveOrg: () => 'org-a',
        getOpenGen: () => 3,
        isMounted: () => true,
        readSessionId: async () => sessionId,
        duplicateEnvelope,
        getEnvelope,
        addSigner,
        setFields,
        removeSigner,
      }),
    ).rejects.toThrow('SIGN_SESSION_MISMATCH');

    expect(getEnvelope).not.toHaveBeenCalled();
    expect(addSigner).not.toHaveBeenCalled();
    expect(setFields).not.toHaveBeenCalled();
    expect(removeSigner).not.toHaveBeenCalled();
  });
});

describe('Wave 47B (#12731) CloneForCounterpartyModal SSR, 44px targets & i18n parity', () => {
  it('renders cleanly in VI and EN with cleared counterparty inputs and >= 44px targets', () => {
    for (const locale of ['vi', 'en'] as const) {
      const html = renderWithIntl(
        <CloneForCounterpartyModal
          open
          onOpenChange={() => undefined}
          orgSlug="org-a"
          envelopeId="env-old"
          envelopeTitle="Hợp đồng dịch vụ 2026"
          envelopeStatus="completed"
          canDuplicate
          documentCount={2}
          signers={SAMPLE_SIGNERS}
          fields={SAMPLE_FIELDS}
          onCompleted={() => undefined}
        />,
        locale,
      );

      expect(html).toContain('data-testid="sign-clone-for-counterparty-modal"');
      expect(html).toContain('data-testid="sign-clone-cp-name-input"');
      expect(html).toContain('data-testid="sign-clone-cp-email-input"');
      expect(html).toContain('data-testid="sign-clone-cp-mst-input"');
      expect(html).toContain('min-h-11');
      // Old counterparty PII must never appear in the fresh clone modal.
      expect(html).not.toContain('Trần Thị Cũ');
      expect(html).not.toContain('cu@example.com');
      expect(html).not.toContain('0312345678');
    }
  });

  it('maintains exact EN/VI key parity, <= 140 chars copy-ratchet, and zero em dashes', () => {
    const enKeys = Object.keys(en.sign.cloneCounterparty).sort();
    const viKeys = Object.keys(viCatalog.sign.cloneCounterparty).sort();
    expect(viKeys).toEqual(enKeys);

    for (const key of enKeys) {
      const enVal = en.sign.cloneCounterparty[key as keyof typeof en.sign.cloneCounterparty];
      const viVal = viCatalog.sign.cloneCounterparty[key as keyof typeof viCatalog.sign.cloneCounterparty];
      expect(enVal.length).toBeLessThanOrEqual(140);
      expect(viVal.length).toBeLessThanOrEqual(140);
      expect(enVal).not.toContain('\u2014');
      expect(viVal).not.toContain('\u2014');
      expect(enVal).not.toContain('\u2013');
      expect(viVal).not.toContain('\u2013');
    }
  });
});
