// SPDX-License-Identifier: AGPL-3.0-only
// Batch 98 P1 regression tests (#12657):
// 1. Cross-org and cross-session addendum PDF upload scope fencing (Refs #12563).
// 2. Per-employee starter onboarding PDF rendering and content verification before sending (Refs #12560).
import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { SignContractDraftVariables } from '@ludy/kernel-contract';
import { buildOfflineStarterContractPdfBytes } from '../src/lib/sign-starter-pdf.ts';

vi.mock('@tanstack/react-router', async () => {
  const { createElement } = await import('react');
  return {
    Link: ({ children, to }: { children?: ReactNode; to?: string }) =>
      createElement('a', { href: typeof to === 'string' ? to : '#' }, children),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const proxyNode = (segments: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_target, prop: string) => {
        if (prop === 'queryOptions') {
          return (options?: { input?: unknown }) => ({
            queryKey: options?.input === undefined ? segments : [...segments, options.input],
            queryFn: () => Promise.reject(new Error('not fetched in unit test')),
          });
        }
        if (prop === 'mutationOptions') {
          return () => ({ mutationFn: () => Promise.resolve({}) });
        }
        if (prop === 'key') return () => segments;
        return proxyNode([...segments, prop]);
      },
    });
  return {
    orpc: proxyNode([]),
    queryClient: new QC({ defaultOptions: { queries: { retry: false } } }),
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

const { executeAddendumCreation } = await import('../src/components/sign/addendum-composer.tsx');
const {
  WAVE43E_ONBOARDING_STARTERS,
  buildOnboardingStarterDraftVariables,
  buildOnboardingStarterFieldsFromDetectedTags,
  buildOnboardingTemplateOptions,
  getDefaultSelectedOnboardingOptionIds,
  sendOnboardingEnvelopeWithInspectRetry,
  sendOnboardingStarterDocument,
  verifyOnboardingStarterDraftVariables,
  verifyOnboardingStarterPdfBytes,
} = await import('../src/components/sign/onboarding-packet-drawer.tsx');

function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64');
}

function makeMinimalPdfBase64(bodyText: string): string {
  const raw = `%PDF-1.4\n1 0 obj\n(${bodyText})\nendobj\n%%EOF\n`;
  return toBase64(new TextEncoder().encode(raw));
}

describe('Batch 98 P1 #1: Cross-org addendum PDF upload scope fencing (#12657, Refs #12563)', () => {
  const baseClauses = [
    { heading: 'Reference', body: 'Ref to parent contract', proposedByAi: false },
    { heading: 'Article 1', body: 'Adjust unit price to 15.000.000 VND', proposedByAi: false },
  ];

  it('aborts before uploadSignPdf when active org switches mid-renderFollowupPdf', async () => {
    let activeOrg: string | null = 'org-a';
    const uploadPdf = vi.fn().mockResolvedValue({ fileId: 'file-should-not-upload' });
    const createFollowupEnvelope = vi.fn().mockResolvedValue({ envelopeId: 'env-should-not-create' });
    const renderFollowupPdf = vi.fn().mockImplementation(async () => {
      // Simulate user switching workspace from org-a to org-b while server renders the PDF.
      activeOrg = 'org-b';
      return {
        filename: 'addendum-01.pdf',
        pdfBase64: makeMinimalPdfBase64('Org A Confidential Addendum'),
      };
    });

    const result = await executeAddendumCreation({
      parentEnvelopeId: 'env-parent-a',
      parentTitle: 'Org A Master Contract',
      title: 'Phụ lục hợp đồng số 01 - Org A Master Contract',
      addendumNumber: '01',
      effectiveDate: '2026-12-25',
      newExpiryDate: null,
      contractValue: '15000000',
      currency: 'VND',
      pdfClauses: baseClauses,
      coverMessage: '',
      copySigners: true,
      pinnedOrgSlug: 'org-a',
      requestGen: 1,
      getActiveOrg: () => activeOrg,
      getOpenGen: () => 1,
      isMounted: () => true,
      readSessionId: async () => 'sess-1',
      renderFollowupPdf,
      uploadPdf,
      createFollowupEnvelope,
    });

    expect(result).toEqual({ cancelled: true });
    expect(renderFollowupPdf).toHaveBeenCalledTimes(1);
    expect(renderFollowupPdf).toHaveBeenCalledWith(expect.anything(), 'org-a', 'sess-1');
    expect(uploadPdf).not.toHaveBeenCalled();
    expect(createFollowupEnvelope).not.toHaveBeenCalled();
  });

  it('aborts without offline fallback upload when org switches during a failed renderFollowupPdf', async () => {
    let activeOrg: string | null = 'org-a';
    const uploadPdf = vi.fn();
    const createFollowupEnvelope = vi.fn();
    const renderFollowupPdf = vi.fn().mockImplementation(async () => {
      activeOrg = 'org-b';
      throw new Error('Network timeout');
    });

    const result = await executeAddendumCreation({
      parentEnvelopeId: 'env-parent-a',
      parentTitle: 'Org A Master Contract',
      title: 'Addendum 01',
      addendumNumber: '01',
      effectiveDate: '2026-12-25',
      newExpiryDate: null,
      contractValue: null,
      currency: 'VND',
      pdfClauses: baseClauses,
      coverMessage: '',
      copySigners: true,
      pinnedOrgSlug: 'org-a',
      requestGen: 1,
      getActiveOrg: () => activeOrg,
      getOpenGen: () => 1,
      isMounted: () => true,
      readSessionId: async () => 'sess-1',
      renderFollowupPdf,
      uploadPdf,
      createFollowupEnvelope,
    });

    expect(result).toEqual({ cancelled: true });
    expect(uploadPdf).not.toHaveBeenCalled();
    expect(createFollowupEnvelope).not.toHaveBeenCalled();
  });

  it('aborts before uploadSignPdf when auth session or openGen changes mid-renderFollowupPdf', async () => {
    let sessionId: string | null = 'sess-1';
    const uploadPdf = vi.fn();
    const createFollowupEnvelope = vi.fn();

    await expect(
      executeAddendumCreation({
        parentEnvelopeId: 'env-parent-a',
        parentTitle: 'Org A Master Contract',
        title: 'Addendum 01',
        addendumNumber: '01',
        effectiveDate: '2026-12-25',
        newExpiryDate: null,
        contractValue: null,
        currency: 'VND',
        pdfClauses: baseClauses,
        coverMessage: '',
        copySigners: true,
        pinnedOrgSlug: 'org-a',
        requestGen: 2,
        getActiveOrg: () => 'org-a',
        getOpenGen: () => 2,
        isMounted: () => true,
        readSessionId: async () => sessionId,
        renderFollowupPdf: vi.fn().mockImplementation(async () => {
          sessionId = 'sess-2';
          return { filename: 'addendum-01.pdf', pdfBase64: makeMinimalPdfBase64('Addendum') };
        }),
        uploadPdf,
        createFollowupEnvelope,
      }),
    ).rejects.toThrow('SIGN_SESSION_MISMATCH');

    expect(uploadPdf).not.toHaveBeenCalled();
    expect(createFollowupEnvelope).not.toHaveBeenCalled();

    let openGen = 3;
    const genResult = await executeAddendumCreation({
      parentEnvelopeId: 'env-parent-a',
      parentTitle: 'Org A Master Contract',
      title: 'Addendum 01',
      addendumNumber: '01',
      effectiveDate: '2026-12-25',
      newExpiryDate: null,
      contractValue: null,
      currency: 'VND',
      pdfClauses: baseClauses,
      coverMessage: '',
      copySigners: true,
      pinnedOrgSlug: 'org-a',
      requestGen: 3,
      getActiveOrg: () => 'org-a',
      getOpenGen: () => openGen,
      isMounted: () => true,
      readSessionId: async () => 'sess-1',
      renderFollowupPdf: vi.fn().mockImplementation(async () => {
        openGen = 4;
        return { filename: 'addendum-01.pdf', pdfBase64: makeMinimalPdfBase64('Addendum') };
      }),
      uploadPdf,
      createFollowupEnvelope,
    });

    expect(genResult).toEqual({ cancelled: true });
    expect(uploadPdf).not.toHaveBeenCalled();
    expect(createFollowupEnvelope).not.toHaveBeenCalled();
  });

  it('aborts before createFollowupEnvelope when org switches mid-uploadSignPdf and passes pinned scope across all 3 steps on happy path', async () => {
    let activeOrg: string | null = 'org-a';
    const createSkipped = vi.fn();
    const abortedMidUpload = await executeAddendumCreation({
      parentEnvelopeId: 'env-parent-a',
      parentTitle: 'Org A Master Contract',
      title: 'Addendum 01',
      addendumNumber: '01',
      effectiveDate: '2026-12-25',
      newExpiryDate: null,
      contractValue: null,
      currency: 'VND',
      pdfClauses: baseClauses,
      coverMessage: '',
      copySigners: true,
      pinnedOrgSlug: 'org-a',
      requestGen: 5,
      getActiveOrg: () => activeOrg,
      getOpenGen: () => 5,
      isMounted: () => true,
      readSessionId: async () => 'sess-1',
      renderFollowupPdf: vi.fn().mockResolvedValue({
        filename: 'addendum-01.pdf',
        pdfBase64: makeMinimalPdfBase64('Addendum'),
      }),
      uploadPdf: vi.fn().mockImplementation(async () => {
        activeOrg = 'org-b';
        return { fileId: 'file-a-1' };
      }),
      createFollowupEnvelope: createSkipped,
    });

    expect(abortedMidUpload).toEqual({ cancelled: true });
    expect(createSkipped).not.toHaveBeenCalled();

    const renderFollowupPdf = vi.fn().mockResolvedValue({
      filename: 'addendum-01.pdf',
      pdfBase64: makeMinimalPdfBase64('Addendum'),
    });
    const uploadPdf = vi.fn().mockResolvedValue({ fileId: 'file-a-2' });
    const createFollowupEnvelope = vi.fn().mockResolvedValue({ envelopeId: 'env-addendum-2' });

    const okResult = await executeAddendumCreation({
      parentEnvelopeId: 'env-parent-a',
      parentTitle: 'Org A Master Contract',
      title: 'Addendum 01',
      addendumNumber: '01',
      effectiveDate: '2026-12-25',
      newExpiryDate: null,
      contractValue: '15000000',
      currency: 'VND',
      pdfClauses: baseClauses,
      coverMessage: 'Please review',
      copySigners: true,
      pinnedOrgSlug: 'org-a',
      requestGen: 6,
      getActiveOrg: () => 'org-a',
      getOpenGen: () => 6,
      isMounted: () => true,
      readSessionId: async () => 'sess-1',
      renderFollowupPdf,
      uploadPdf,
      createFollowupEnvelope,
    });

    expect(okResult).toEqual({ cancelled: false, envelopeId: 'env-addendum-2' });
    expect(renderFollowupPdf).toHaveBeenCalledWith(expect.anything(), 'org-a', 'sess-1');
    expect(uploadPdf).toHaveBeenCalledWith(expect.any(File), 'org-a', 'sess-1');
    expect(createFollowupEnvelope).toHaveBeenCalledWith(
      expect.objectContaining({
        parentEnvelopeId: 'env-parent-a',
        sourceFileId: 'file-a-2',
        copySigners: true,
      }),
      'org-a',
      'sess-1',
    );
  });
});

describe('Batch 98 P1 #2: Starter onboarding PDFs populate selected employee name before sending (#12657, Refs #12560)', () => {
  it('populates partyB.name with the selected employee name across all 5 Wave 43E starter kinds and rejects placeholders', () => {
    const hireName = 'Nguyễn Minh Khôi';
    for (const starter of WAVE43E_ONBOARDING_STARTERS) {
      const vars = buildOnboardingStarterDraftVariables({
        starterKind: starter.kind,
        hireName,
        companyName: 'Công ty TNHH Bình An',
        companyRepName: 'Lê Thu Hà',
        packetCode: 'ONB-261225-ABCD',
        locale: 'vi',
        effectiveDate: '2026-12-25',
      });
      expect(vars.partyB.name).toBe(hireName);
      expect(vars.partyB.name).not.toContain('Nhân viên (Bên B)');
      expect(vars.partyA.name).toBe('Công ty TNHH Bình An');
      expect(vars.partyA.representative).toBe('Lê Thu Hà');
      expect(() => verifyOnboardingStarterDraftVariables(vars, hireName)).not.toThrow();
    }

    const placeholderVars: SignContractDraftVariables = {
      ...buildOnboardingStarterDraftVariables({
        starterKind: 'internal_employee_nda',
        hireName,
        companyName: 'Công ty TNHH Bình An',
        locale: 'vi',
        effectiveDate: '2026-12-25',
      }),
      partyB: { name: 'Nhân viên (Bên B)', taxCode: null, address: null, representative: null },
    };
    expect(() => verifyOnboardingStarterDraftVariables(placeholderVars, hireName)).toThrow();
    expect(() => verifyOnboardingStarterDraftVariables(placeholderVars, 'Nhân viên (Bên B)')).toThrow();
  });

  it('fails cleanly without uploading or sending when server renderStarterContractPdf returns a 5xx error', async () => {
    const hireName = 'Nguyễn Minh Khôi';
    const renderStarterContractPdf = vi
      .fn()
      .mockRejectedValue(Object.assign(new Error('Internal Server Error'), { status: 503 }));
    const uploadPdf = vi.fn();
    const createEnvelope = vi.fn();
    const addSigner = vi.fn();
    const setFields = vi.fn();

    await expect(
      sendOnboardingStarterDocument({
        starterKind: 'internal_employee_nda',
        envelopeTitle: '[ONB-261225-ABCD 1/3] Nguyễn Minh Khôi - Cam kết bảo mật thông tin nhân sự',
        packetCode: 'ONB-261225-ABCD',
        hire: { name: hireName, email: 'khoi.nguyen@example.com', phone: null },
        companyRep: { name: 'Lê Thu Hà', email: 'ha.le@example.com', phone: null },
        companyName: 'Công ty TNHH Bình An',
        deliveryMode: 'email',
        locale: 'vi',
        targetSlug: 'acme',
        expectedSessionId: 'sess-1',
        isScopeCurrent: () => true,
        renderStarterContractPdf,
        uploadPdf,
        createEnvelope,
        addSigner,
        setFields,
      }),
    ).rejects.toThrow('Internal Server Error');

    expect(renderStarterContractPdf).toHaveBeenCalledWith(
      expect.objectContaining({
        templateKind: 'internal_employee_nda',
        partyB: expect.objectContaining({ name: hireName }),
      }),
      'acme',
      'sess-1',
    );
    expect(uploadPdf).not.toHaveBeenCalled();
    expect(createEnvelope).not.toHaveBeenCalled();
    expect(addSigner).not.toHaveBeenCalled();
    expect(setFields).not.toHaveBeenCalled();
  });

  it('refuses to upload or send if a rendered PDF still contains placeholder Party B text', async () => {
    const placeholderVars: SignContractDraftVariables = {
      ...buildOnboardingStarterDraftVariables({
        starterKind: 'employee_asset_handover',
        hireName: 'Trần Thị Bình',
        companyName: 'Công ty TNHH Bình An',
        locale: 'vi',
        effectiveDate: '2026-12-25',
      }),
      partyB: { name: 'Nhân viên (Bên B)', taxCode: null, address: null, representative: null },
    };
    const badPdfBytes = buildOfflineStarterContractPdfBytes(placeholderVars);
    const uploadPdf = vi.fn();
    const createEnvelope = vi.fn();

    await expect(
      sendOnboardingStarterDocument({
        starterKind: 'employee_asset_handover',
        envelopeTitle: '[ONB-261225-ABCD 2/3] Trần Thị Bình - Biên bản bàn giao tài sản',
        packetCode: 'ONB-261225-ABCD',
        hire: { name: 'Trần Thị Bình', email: 'binh.tran@example.com', phone: null },
        companyRep: { name: 'Lê Thu Hà', email: 'ha.le@example.com', phone: null },
        companyName: 'Công ty TNHH Bình An',
        deliveryMode: 'email',
        locale: 'vi',
        targetSlug: 'acme',
        expectedSessionId: 'sess-1',
        isScopeCurrent: () => true,
        renderStarterContractPdf: vi.fn().mockResolvedValue({
          filename: 'bad.pdf',
          pdfBase64: toBase64(badPdfBytes),
          pageCount: 1,
        }),
        uploadPdf,
        createEnvelope,
        addSigner: vi.fn(),
        setFields: vi.fn(),
      }),
    ).rejects.toThrow(/placeholder Party B/i);

    expect(uploadPdf).not.toHaveBeenCalled();
    expect(createEnvelope).not.toHaveBeenCalled();
  });

  it('aborts onboarding starter upload if active org switches mid-renderStarterContractPdf', async () => {
    let scopeCurrent = true;
    const uploadPdf = vi.fn();
    const createEnvelope = vi.fn();

    const res = await sendOnboardingStarterDocument({
      starterKind: 'company_handbook_ack',
      envelopeTitle: '[ONB-261225-ABCD 3/3] Phạm Gia Huy - Nội quy công ty',
      packetCode: 'ONB-261225-ABCD',
      hire: { name: 'Phạm Gia Huy', email: 'huy.pham@example.com', phone: null },
      companyRep: { name: 'Lê Thu Hà', email: 'ha.le@example.com', phone: null },
      companyName: 'Công ty TNHH Bình An',
      deliveryMode: 'email',
      locale: 'vi',
      targetSlug: 'org-a',
      expectedSessionId: 'sess-1',
      isScopeCurrent: () => scopeCurrent,
      renderStarterContractPdf: vi.fn().mockImplementation(async () => {
        scopeCurrent = false;
        return {
          filename: 'handbook.pdf',
          pdfBase64: makeMinimalPdfBase64('Pham Gia Huy'),
          pageCount: 1,
        };
      }),
      uploadPdf,
      createEnvelope,
      addSigner: vi.fn(),
      setFields: vi.fn(),
    });

    expect(res).toEqual({ cancelled: true });
    expect(uploadPdf).not.toHaveBeenCalled();
    expect(createEnvelope).not.toHaveBeenCalled();
  });

  it('accepts employee names with parentheses in PDF-literal escaped offline fallback PDFs', () => {
    const hireWithParens = 'Nguyễn Văn A (Kinh doanh)';
    const vars = buildOnboardingStarterDraftVariables({
      starterKind: 'internal_employee_nda',
      hireName: hireWithParens,
      companyName: 'Công ty TNHH Bình An',
      locale: 'vi',
      effectiveDate: '2026-12-25',
    });
    const pdfBytes = buildOfflineStarterContractPdfBytes(vars);
    expect(() =>
      verifyOnboardingStarterPdfBytes(pdfBytes, hireWithParens, { requireAsciiNameMatch: true }),
    ).not.toThrow();
  });

  it('refreshes envelope version after async inspection completes and succeeds on retry', async () => {
    const sendEnvelope = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error('not inspected'), { code: 'SIGN_DOCUMENT_NOT_INSPECTED' }))
      .mockResolvedValueOnce({ status: 'sent' });
    const getEnvelope = vi
      .fn()
      .mockResolvedValueOnce({
        envelope: {
          title: '[ONB-261225-ABCD 1/3] Nguyễn Minh Khôi - NDA',
          status: 'draft',
          inspectStatus: 'pending',
          version: 4,
        },
      })
      .mockResolvedValueOnce({
        envelope: {
          title: '[ONB-261225-ABCD 1/3] Nguyễn Minh Khôi - NDA',
          status: 'draft',
          inspectStatus: 'passed',
          version: 5,
        },
      });

    const status = await sendOnboardingEnvelopeWithInspectRetry({
      envelopeId: 'env-onb-retry-1',
      expectedTitle: '[ONB-261225-ABCD 1/3] Nguyễn Minh Khôi - NDA',
      initialVersion: 4,
      targetSlug: 'acme',
      expectedSessionId: 'sess-1',
      isScopeCurrent: () => true,
      sendEnvelope,
      getEnvelope,
      maxAttempts: 4,
      delayMs: 0,
    });

    expect(status).toBe('sent');
    expect(getEnvelope).toHaveBeenCalledWith('env-onb-retry-1', 'acme', 'sess-1');
    expect(sendEnvelope).toHaveBeenNthCalledWith(
      1,
      'env-onb-retry-1',
      { expectedVersion: 4 },
      'acme',
      'sess-1',
    );
    expect(sendEnvelope).toHaveBeenNthCalledWith(
      2,
      'env-onb-retry-1',
      { expectedVersion: 5 },
      'acme',
      'sess-1',
    );
  });

  it('places onboarding starter fields directly on detected PDF anchor tags when inspection completes', async () => {
    const detectedTags = [
      {
        pageNumber: 1,
        fieldType: 'signature' as const,
        roleKey: 'r1',
        required: true,
        label: 'Chữ ký Bên A',
        xNorm: 0.12,
        yNorm: 0.61,
        wNorm: 0.28,
        hNorm: 0.06,
      },
      {
        pageNumber: 1,
        fieldType: 'signature' as const,
        roleKey: 'r2',
        required: true,
        label: 'Chữ ký Bên B',
        xNorm: 0.56,
        yNorm: 0.61,
        wNorm: 0.28,
        hNorm: 0.06,
      },
    ];

    const mapped = buildOnboardingStarterFieldsFromDetectedTags(
      detectedTags,
      { partyASignerId: 's-a', partyBSignerId: 's-b' },
      1,
      true,
    );
    expect(mapped).toHaveLength(2);
    expect(mapped[0]).toMatchObject({ signerId: 's-a', xNorm: 0.12, yNorm: 0.61, fieldType: 'signature' });
    expect(mapped[1]).toMatchObject({ signerId: 's-b', xNorm: 0.56, yNorm: 0.61, fieldType: 'signature' });

    const setFields = vi.fn().mockResolvedValue({ version: 5 });
    const onEnvelopeCreated = vi.fn();
    const res = await sendOnboardingStarterDocument({
      starterKind: 'internal_employee_nda',
      envelopeTitle: '[ONB-261225-ABCD 1/3] Nguyễn Minh Khôi - NDA',
      packetCode: 'ONB-261225-ABCD',
      hire: { name: 'Nguyễn Minh Khôi', email: 'khoi@example.com', phone: null },
      companyRep: { name: 'Lê Thu Hà', email: 'ha@example.com', phone: null },
      companyRepName: 'Lê Thu Hà',
      companyName: 'Công ty TNHH Bình An',
      deliveryMode: 'email',
      locale: 'vi',
      targetSlug: 'acme',
      expectedSessionId: 'sess-1',
      isScopeCurrent: () => true,
      renderStarterContractPdf: vi.fn().mockResolvedValue({
        filename: 'nda.pdf',
        pdfBase64: makeMinimalPdfBase64('Nguyen Minh Khoi'),
        pageCount: 1,
      }),
      uploadPdf: vi.fn().mockResolvedValue({ fileId: 'file-1' }),
      createEnvelope: vi.fn().mockResolvedValue({ envelopeId: 'env-tag-1', version: 1 }),
      addSigner: vi
        .fn()
        .mockResolvedValueOnce({ signerId: 's-a', version: 2 })
        .mockResolvedValueOnce({ signerId: 's-b', version: 3 }),
      getEnvelope: vi.fn().mockResolvedValue({
        envelope: {
          inspectStatus: 'passed',
          detectedTags,
        },
      }),
      inspectPollDelayMs: 0,
      setFields,
      onEnvelopeCreated,
    });

    expect(res).toEqual({ cancelled: false, envelopeId: 'env-tag-1', version: 5, fieldsAligned: true });
    expect(onEnvelopeCreated).toHaveBeenCalledWith('env-tag-1');
    expect(setFields).toHaveBeenCalledWith(
      'env-tag-1',
      expect.arrayContaining([
        expect.objectContaining({ signerId: 's-a', yNorm: 0.61 }),
        expect.objectContaining({ signerId: 's-b', yNorm: 0.61 }),
      ]),
      'acme',
      'sess-1',
    );
  });

  it('skips setFields and marks fieldsAligned false when inspection stays pending through the poll window', async () => {
    const setFields = vi.fn().mockResolvedValue({ version: 4 });
    const res = await sendOnboardingStarterDocument({
      starterKind: 'internal_employee_nda',
      envelopeTitle: '[ONB-261225-ABCD 1/3] Nguyễn Minh Khôi - NDA',
      packetCode: 'ONB-261225-ABCD',
      hire: { name: 'Nguyễn Minh Khôi', email: 'khoi@example.com', phone: null },
      companyRep: { name: 'Lê Thu Hà', email: 'ha@example.com', phone: null },
      companyRepName: 'Lê Thu Hà',
      companyName: 'Công ty TNHH Bình An',
      deliveryMode: 'email',
      locale: 'vi',
      targetSlug: 'acme',
      expectedSessionId: 'sess-1',
      isScopeCurrent: () => true,
      renderStarterContractPdf: vi.fn().mockResolvedValue({
        filename: 'nda.pdf',
        pdfBase64: makeMinimalPdfBase64('Nguyen Minh Khoi'),
        pageCount: 1,
      }),
      uploadPdf: vi.fn().mockResolvedValue({ fileId: 'file-1' }),
      createEnvelope: vi.fn().mockResolvedValue({ envelopeId: 'env-pending-1', version: 1 }),
      addSigner: vi
        .fn()
        .mockResolvedValueOnce({ signerId: 's-a', version: 2 })
        .mockResolvedValueOnce({ signerId: 's-b', version: 3 }),
      getEnvelope: vi.fn().mockResolvedValue({
        envelope: {
          inspectStatus: 'pending',
          detectedTags: [],
        },
      }),
      inspectPollAttempts: 2,
      inspectPollDelayMs: 0,
      setFields,
    });

    expect(res).toEqual({ cancelled: false, envelopeId: 'env-pending-1', version: 3, fieldsAligned: false });
    expect(setFields).not.toHaveBeenCalled();
  });

  it('defaults to per-employee starter options and tags duplicate active starter templates as opt-in draft-review', () => {
    const baseTemplate = {
      description: null,
      routingMode: 'parallel' as const,
      subject: null,
      message: null,
      expiresInHours: null,
      status: 'active' as const,
      inspectStatus: 'passed' as const,
      inspectError: null,
      pageCount: 1,
      roleCount: 2,
      nonCcRoleCount: 2,
      fieldCount: 6,
      directLink: null,
      version: 4,
      archivedAt: null,
      createdAt: '2026-12-24T00:00:00.000Z',
      updatedAt: '2026-12-24T00:00:00.000Z',
    };
    const options = buildOnboardingTemplateOptions(
      [
        { ...baseTemplate, id: 'tpl-activated-nda-1', title: 'Cam kết bảo mật thông tin nhân sự' },
        { ...baseTemplate, id: 'tpl-activated-nda-2', title: 'Cam kết bảo mật thông tin nhân sự (bản 2)' },
      ],
      'vi',
    );

    const defaults = getDefaultSelectedOnboardingOptionIds(options);
    expect(defaults).toEqual([
      'starter:internal_employee_nda',
      'starter:employee_asset_handover',
      'starter:company_handbook_ack',
    ]);
    // Both saved NDA templates remain opt-in and tagged with starterKind so neither can bypass draft review.
    const saved1 = options.find((opt) => opt.templateId === 'tpl-activated-nda-1');
    const saved2 = options.find((opt) => opt.templateId === 'tpl-activated-nda-2');
    expect(saved1?.defaultSelected).toBe(false);
    expect(saved1?.starterKind).toBe('internal_employee_nda');
    expect(saved2?.defaultSelected).toBe(false);
    expect(saved2?.starterKind).toBe('internal_employee_nda');
  });

  it('never prints the employee name as company representative or Party A signer when companyRepName is blank', async () => {
    const renderStarterContractPdf = vi.fn().mockResolvedValue({
      filename: 'nda.pdf',
      pdfBase64: makeMinimalPdfBase64('Nguyen Minh Khoi'),
      pageCount: 1,
    });
    const addSigner = vi
      .fn()
      .mockResolvedValueOnce({ signerId: 's-1', version: 2 })
      .mockResolvedValueOnce({ signerId: 's-2', version: 3 });
    const res = await sendOnboardingStarterDocument({
      starterKind: 'internal_employee_nda',
      envelopeTitle: '[ONB-261225-ABCD 1/3] Nguyễn Minh Khôi - NDA',
      packetCode: 'ONB-261225-ABCD',
      hire: { name: 'Nguyễn Minh Khôi', email: 'khoi@example.com', phone: null },
      companyRep: { name: 'Công ty TNHH Bình An', email: 'hr@example.com', phone: null },
      companyRepName: null,
      companyName: 'Công ty TNHH Bình An',
      deliveryMode: 'email',
      locale: 'vi',
      targetSlug: 'acme',
      expectedSessionId: 'sess-1',
      isScopeCurrent: () => true,
      renderStarterContractPdf,
      uploadPdf: vi.fn().mockResolvedValue({ fileId: 'file-1' }),
      createEnvelope: vi.fn().mockResolvedValue({ envelopeId: 'env-1', version: 1 }),
      addSigner,
      setFields: vi.fn().mockResolvedValue({ version: 4 }),
    });

    expect(res).toEqual({ cancelled: false, envelopeId: 'env-1', version: 4, fieldsAligned: false });
    expect(renderStarterContractPdf).toHaveBeenCalledWith(
      expect.objectContaining({
        partyA: expect.objectContaining({
          name: 'Công ty TNHH Bình An',
          representative: null,
        }),
        partyB: expect.objectContaining({
          name: 'Nguyễn Minh Khôi',
        }),
      }),
      'acme',
      'sess-1',
    );
    expect(addSigner).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ name: 'Công ty TNHH Bình An' }),
      'acme',
      'sess-1',
    );
  });

  it('rejects missing companyName before calling renderStarterContractPdf or uploadPdf', async () => {
    const renderStarterContractPdf = vi.fn();
    const uploadPdf = vi.fn();

    await expect(
      sendOnboardingStarterDocument({
        starterKind: 'internal_employee_nda',
        envelopeTitle: '[ONB-261225-ABCD 1/3] Nguyễn Minh Khôi - NDA',
        packetCode: 'ONB-261225-ABCD',
        hire: { name: 'Nguyễn Minh Khôi', email: 'khoi@example.com', phone: null },
        companyRep: { name: 'Lê Thu Hà', email: 'ha@example.com', phone: null },
        companyName: null,
        deliveryMode: 'email',
        locale: 'vi',
        targetSlug: 'acme',
        expectedSessionId: 'sess-1',
        isScopeCurrent: () => true,
        renderStarterContractPdf,
        uploadPdf,
        createEnvelope: vi.fn(),
        addSigner: vi.fn(),
        setFields: vi.fn(),
      }),
    ).rejects.toThrow(/Organization name is required/i);

    expect(renderStarterContractPdf).not.toHaveBeenCalled();
    expect(uploadPdf).not.toHaveBeenCalled();
  });
});
