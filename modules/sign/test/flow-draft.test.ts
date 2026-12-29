// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Ludy Flows x eSign draft proposal helpers (#13686):
// deterministic template merge prefill (100% AI-off), decimal money handling,
// renewal brief sanitization, and strict confidentiality refusals on hr_contract / meeting_minutes.
import { describe, expect, it } from 'vitest';
import {
  FLOW_PROPOSAL_ACTIONS,
  SIGN_FLOW_DRAFT_COMMAND,
  zSignEnvelopeDraftCreateApprovedPayload,
} from '@ludy/kernel-contract';
import {
  assertAllowedFlowSourceKind,
  buildDeterministicSignFlowDraftPayload,
  buildUnambiguousSignerEmailMap,
  sanitizeRenewalBrief,
} from '../src/flow-draft.ts';

describe('eSign flow draft proposal helpers (#13686)', () => {
  it('registers sign.envelope_draft.create_approved in FLOW_PROPOSAL_ACTIONS', () => {
    expect((FLOW_PROPOSAL_ACTIONS as readonly string[]).includes(SIGN_FLOW_DRAFT_COMMAND)).toBe(true);
  });

  it('refuses confidential hr_contract and meeting_minutes source kinds', () => {
    expect(() => assertAllowedFlowSourceKind('hr_contract')).toThrow(/Confidential/);
    expect(() => assertAllowedFlowSourceKind('meeting_minutes')).toThrow(/Confidential/);
    expect(() => assertAllowedFlowSourceKind('external_archived')).toThrow(/not supported/);
    expect(assertAllowedFlowSourceKind('standalone')).toBe('standalone');
    expect(assertAllowedFlowSourceKind('crm_quote')).toBe('crm_quote');
    expect(assertAllowedFlowSourceKind('crm_order')).toBe('crm_order');
    expect(assertAllowedFlowSourceKind('project_acceptance')).toBe('project_acceptance');

    expect(() =>
      buildDeterministicSignFlowDraftPayload({
        payload: { templateId: '01900000-0000-7000-8000-000000000001', sourceKind: 'hr_contract' },
      }),
    ).toThrow(/Confidential/);

    expect(() =>
      buildDeterministicSignFlowDraftPayload({
        payload: { templateId: '01900000-0000-7000-8000-000000000001' },
        sourceEnvelopeSourceKind: 'meeting_minutes',
      }),
    ).toThrow(/Confidential/);
  });

  it('sanitizes renewal brief by stripping HTML, URLs, and control characters', () => {
    expect(
      sanitizeRenewalBrief('  <b>Gia hạn</b>\u200b hợp đồng https://evil.test/x   2027  '),
    ).toBe('Gia hạn hợp đồng 2027');
    expect(sanitizeRenewalBrief('   \u202e   ')).toBeNull();
    expect(sanitizeRenewalBrief('a'.repeat(800))?.length).toBe(600);
  });

  it('deterministically prefills merge variables and money strings with AI off', () => {
    const built = buildDeterministicSignFlowDraftPayload({
      payload: {
        templateId: '01900000-0000-7000-8000-000000000010',
        dealId: '01900000-0000-7000-8000-000000000020',
        mergeValues: { custom_clause: 'Thanh toán 30 ngày' },
        renewalBrief: 'Gia hạn dịch vụ 12 tháng https://phish.example',
      },
      templateTitle: 'Hợp đồng dịch vụ',
      templateMergeVariables: ['party_name', 'tax_code', 'contract_value', 'currency', 'renewal_brief'],
      party: {
        id: '01900000-0000-7000-8000-000000000030',
        name: 'Công ty TNHH Ánh Dương',
        taxCode: '0101234567',
        address: '123 Nguyễn Huệ, TP.HCM',
        email: 'ky@anhduong.example.test',
        phone: null,
      },
      dealAmount: '125000000.50',
      dealCurrency: 'vnd',
    });

    expect(built.title).toBe('Hợp đồng dịch vụ - Công ty TNHH Ánh Dương');
    expect(built.sourceKind).toBe('standalone');
    expect(built.contractValue).toBe('125000000.5');
    expect(built.currency).toBe('VND');
    expect(built.renewalBrief).toBe('Gia hạn dịch vụ 12 tháng');
    expect(built.mergeValues).toEqual({
      party_name: 'Công ty TNHH Ánh Dương',
      tax_code: '0101234567',
      contract_value: '125000000.5',
      currency: 'VND',
      custom_clause: 'Thanh toán 30 ngày',
    });
    expect(built.recipients).toHaveLength(1);
    expect(built.recipients[0]?.email).toBe('ky@anhduong.example.test');
    expect(built.recipients[0]?.deliveryMode).toBe('email');
    expect(zSignEnvelopeDraftCreateApprovedPayload.safeParse(built).success).toBe(true);
    // Schema must strictly reject any attempt to sneak in autoSend.
    expect(
      zSignEnvelopeDraftCreateApprovedPayload.safeParse({ ...built, autoSend: true }).success,
    ).toBe(false);
  });

  it('assigns CRM party to the sole open non-CC template role (e.g. r1 fixed, r2 open)', () => {
    const built = buildDeterministicSignFlowDraftPayload({
      payload: { templateId: '01900000-0000-7000-8000-000000000010' },
      templateTitle: 'Hợp đồng khung',
      templateRoles: [
        {
          roleKey: 'r1',
          signerRole: 'signer',
          roleLabel: 'Bên A',
          routingOrder: 1,
          deliveryMode: 'email',
          requireEmailOtp: false,
          fixedUserId: '01900000-0000-7000-8000-000000000099',
        },
        {
          roleKey: 'r2',
          signerRole: 'signer',
          roleLabel: 'Bên B',
          routingOrder: 2,
          deliveryMode: 'email',
          requireEmailOtp: true,
          fixedUserId: null,
        },
      ],
      party: {
        id: '01900000-0000-7000-8000-000000000030',
        name: 'Công ty TNHH Bình Minh',
        taxCode: '0311112222',
        address: null,
        email: 'ky@binhminh.example.test',
        phone: null,
      },
    });
    expect(built.recipients).toEqual([
      {
        roleKey: 'r2',
        signerRole: 'signer',
        roleLabel: 'Bên B',
        routingOrder: 2,
        name: 'Công ty TNHH Bình Minh',
        email: 'ky@binhminh.example.test',
        phone: null,
        deliveryMode: 'email',
        requireEmailOtp: true,
      },
    ]);
  });

  it('prefers explicit deal price over inferred old quote price and defaults renewals to standalone', () => {
    const built = buildDeterministicSignFlowDraftPayload({
      payload: {
        sourceEnvelopeId: '01900000-0000-7000-8000-000000000050',
        dealId: '01900000-0000-7000-8000-000000000060',
      },
      sourceEnvelopeTitle: 'Hợp đồng cũ',
      sourceEnvelopeStatus: 'completed',
      sourceEnvelopeSourceKind: 'crm_quote',
      sourceEnvelopeSourceId: '01900000-0000-7000-8000-000000000070',
      dealAmount: '95000000',
      dealCurrency: 'USD',
      quoteTotal: '50000000',
      quoteCurrency: 'VND',
      quoteIsExplicit: false,
    });
    expect(built.sourceKind).toBe('standalone');
    expect(built.sourceId).toBeNull();
    expect(built.contractValue).toBe('95000000');
    expect(built.currency).toBe('USD');
  });

  it('refuses ambiguous role_key=null source signers against multi-role templates', () => {
    const templateRoles = [
      {
        roleKey: 'r1',
        signerRole: 'signer' as const,
        roleLabel: 'Bên A',
        routingOrder: 1,
        deliveryMode: 'email' as const,
        requireEmailOtp: false,
        fixedUserId: '01900000-0000-7000-8000-000000000099',
      },
      {
        roleKey: 'r2',
        signerRole: 'signer' as const,
        roleLabel: 'Bên B',
        routingOrder: 2,
        deliveryMode: 'email' as const,
        requireEmailOtp: false,
        fixedUserId: null,
      },
    ];
    // Single null-key customer signer maps cleanly to the sole open role r2, never fixed r1.
    const single = buildDeterministicSignFlowDraftPayload({
      payload: {
        templateId: '01900000-0000-7000-8000-000000000010',
        sourceEnvelopeId: '01900000-0000-7000-8000-000000000050',
      },
      templateRoles,
      sourceEnvelopeSigners: [
        {
          roleKey: null,
          signerRole: 'signer',
          roleLabel: 'Khách',
          routingOrder: 1,
          name: 'Khách hàng',
          email: 'khach@example.test',
          phone: null,
          deliveryMode: 'email',
          requireEmailOtp: false,
        },
      ],
    });
    expect(single.recipients[0]?.roleKey).toBe('r2');

    // Two null-key signers against template roles must fail closed as ambiguous.
    expect(() =>
      buildDeterministicSignFlowDraftPayload({
        payload: {
          templateId: '01900000-0000-7000-8000-000000000010',
          sourceEnvelopeId: '01900000-0000-7000-8000-000000000050',
        },
        templateRoles,
        sourceEnvelopeSigners: [
          {
            roleKey: null,
            signerRole: 'signer',
            roleLabel: 'S1',
            routingOrder: 1,
            name: 'A',
            email: 'a@example.test',
            phone: null,
            deliveryMode: 'email',
            requireEmailOtp: false,
          },
          {
            roleKey: null,
            signerRole: 'signer',
            roleLabel: 'S2',
            routingOrder: 2,
            name: 'B',
            email: 'b@example.test',
            phone: null,
            deliveryMode: 'email',
            requireEmailOtp: false,
          },
        ],
      }),
    ).toThrow(/unambiguously/);
  });

  it('rejects conflicting quoteId/salesOrderId vs sourceId fail-closed (#13747)', () => {
    const quoteA = '01900000-0000-7000-8000-0000000001ab';
    const quoteB = '01900000-0000-7000-8000-0000000001cd';
    const orderA = '01900000-0000-7000-8000-0000000002ef';
    const orderB = '01900000-0000-7000-8000-000000000202';
    const tplId = '01900000-0000-7000-8000-000000000010';

    expect(() =>
      buildDeterministicSignFlowDraftPayload({
        payload: { templateId: tplId, sourceKind: 'crm_quote', quoteId: quoteA, sourceId: quoteB },
      }),
    ).toThrow(/Conflicting quoteId and sourceId/);

    expect(() =>
      buildDeterministicSignFlowDraftPayload({
        payload: { templateId: tplId, quoteId: quoteA, sourceId: quoteB },
      }),
    ).toThrow(/Conflicting quoteId and sourceId/);

    expect(() =>
      buildDeterministicSignFlowDraftPayload({
        payload: { templateId: tplId, sourceKind: 'crm_quote', quoteId: quoteA, sourceId: null },
      }),
    ).toThrow(/Explicit null sourceId conflicts with quoteId/);

    expect(() =>
      buildDeterministicSignFlowDraftPayload({
        payload: { templateId: tplId, sourceKind: 'crm_quote', sourceId: quoteA, salesOrderId: orderA },
      }),
    ).toThrow(/salesOrderId cannot be combined with crm_quote/);

    expect(() =>
      buildDeterministicSignFlowDraftPayload({
        payload: { templateId: tplId, quoteId: quoteA, salesOrderId: orderA },
      }),
    ).toThrow(/salesOrderId cannot be combined with crm_quote/);

    expect(() =>
      buildDeterministicSignFlowDraftPayload({
        payload: { templateId: tplId, sourceKind: 'crm_order', salesOrderId: orderA, sourceId: orderB },
      }),
    ).toThrow(/Conflicting salesOrderId and sourceId/);

    expect(() =>
      buildDeterministicSignFlowDraftPayload({
        payload: { templateId: tplId, salesOrderId: orderA, sourceId: orderB },
      }),
    ).toThrow(/Conflicting salesOrderId and sourceId/);

    expect(() =>
      buildDeterministicSignFlowDraftPayload({
        payload: { templateId: tplId, sourceKind: 'crm_order', salesOrderId: orderA, sourceId: null },
      }),
    ).toThrow(/Explicit null sourceId conflicts with salesOrderId/);

    expect(() =>
      buildDeterministicSignFlowDraftPayload({
        payload: { templateId: tplId, sourceKind: 'crm_order', sourceId: orderA, quoteId: quoteA },
      }),
    ).toThrow(/quoteId cannot be combined with crm_order/);

    expect(() =>
      buildDeterministicSignFlowDraftPayload({
        payload: { templateId: tplId, sourceKind: 'standalone', sourceId: quoteA },
      }),
    ).toThrow(/Standalone draft proposals cannot specify/);

    expect(() =>
      buildDeterministicSignFlowDraftPayload({
        payload: { templateId: tplId, sourceKind: 'standalone', quoteId: quoteA },
      }),
    ).toThrow(/Standalone draft proposals cannot specify/);

    const matchedQuote = buildDeterministicSignFlowDraftPayload({
      payload: {
        templateId: tplId,
        sourceKind: 'crm_quote',
        quoteId: quoteA,
        sourceId: quoteA.toUpperCase(),
      },
    });
    expect(matchedQuote.sourceKind).toBe('crm_quote');
    expect(matchedQuote.sourceId).toBe(quoteA);

    const inferredQuote = buildDeterministicSignFlowDraftPayload({
      payload: { templateId: tplId, sourceKind: 'crm_quote', quoteId: quoteA },
    });
    expect(inferredQuote.sourceKind).toBe('crm_quote');
    expect(inferredQuote.sourceId).toBe(quoteA);

    const matchedOrder = buildDeterministicSignFlowDraftPayload({
      payload: {
        templateId: tplId,
        sourceKind: 'crm_order',
        salesOrderId: orderA,
        sourceId: orderA.toUpperCase(),
      },
    });
    expect(matchedOrder.sourceKind).toBe('crm_order');
    expect(matchedOrder.sourceId).toBe(orderA);
  });

  it('rejects mergeValues on non-template proposals (#13747)', () => {
    expect(() =>
      buildDeterministicSignFlowDraftPayload({
        payload: {
          sourceEnvelopeId: '01900000-0000-7000-8000-000000000050',
          mergeValues: { party_name: 'Acme' },
        },
      }),
    ).toThrow(/mergeValues is only supported for template-based/);

    expect(() =>
      buildDeterministicSignFlowDraftPayload({
        payload: {
          sourceFileId: '01900000-0000-7000-8000-000000000051',
          mergeValues: { party_name: 'Acme' },
        },
      }),
    ).toThrow(/mergeValues is only supported for template-based/);

    const emptyMerge = buildDeterministicSignFlowDraftPayload({
      payload: {
        sourceFileId: '01900000-0000-7000-8000-000000000051',
        mergeValues: {},
      },
    });
    expect(emptyMerge.mergeValues).toBeUndefined();
  });

  it('keeps recipients empty for zero-role templates even when CRM party/deal context is present (#13727)', () => {
    const built = buildDeterministicSignFlowDraftPayload({
      payload: {
        templateId: '01900000-0000-7000-8000-000000000010',
        dealId: '01900000-0000-7000-8000-000000000020',
      },
      templateTitle: 'Mẫu chưa cấu hình vai trò',
      templateRoles: [],
      party: {
        id: '01900000-0000-7000-8000-000000000030',
        name: 'Công ty Sao Mai',
        taxCode: '0312345678',
        address: null,
        email: 'hopdong@saomai.example.test',
        phone: null,
      },
      dealAmount: '48000000',
      dealCurrency: 'VND',
    });
    expect(built.recipients).toEqual([]);
    expect(built.partyId).toBe('01900000-0000-7000-8000-000000000030');
    expect(built.contractValue).toBe('48000000');

    const withSourceSigners = buildDeterministicSignFlowDraftPayload({
      payload: {
        templateId: '01900000-0000-7000-8000-000000000010',
        sourceEnvelopeId: '01900000-0000-7000-8000-000000000050',
      },
      templateTitle: 'Mẫu chưa cấu hình vai trò',
      templateRoles: [],
      sourceEnvelopeSigners: [
        {
          roleKey: null,
          signerRole: 'signer',
          roleLabel: 'Khách hàng',
          routingOrder: 1,
          name: 'Khách hàng cũ',
          email: 'khach@example.test',
          phone: null,
          deliveryMode: 'email',
          requireEmailOtp: false,
        },
      ],
    });
    expect(withSourceSigners.recipients).toEqual([]);
  });

  it('skips cc recipients and ambiguous duplicate emails when indexing signer emails (#13727)', () => {
    const map = buildUnambiguousSignerEmailMap([
      {
        roleKey: 'r1',
        signerRole: 'signer',
        roleLabel: 'Giám đốc',
        routingOrder: 1,
        name: 'Owner',
        email: ' Boss@Example.Test ',
        phone: null,
        deliveryMode: 'email',
        requireEmailOtp: false,
      },
      {
        roleKey: 'cc1',
        signerRole: 'cc',
        roleLabel: 'CC',
        routingOrder: 2,
        name: 'Owner CC',
        email: 'boss@example.test',
        phone: null,
        deliveryMode: 'email',
        requireEmailOtp: false,
      },
      {
        roleKey: 'r2',
        signerRole: 'signer',
        roleLabel: 'Đại diện 1',
        routingOrder: 3,
        name: 'Rep 1',
        email: 'shared@example.test',
        phone: null,
        deliveryMode: 'email',
        requireEmailOtp: false,
      },
      {
        roleKey: 'r3',
        signerRole: 'approver',
        roleLabel: 'Đại diện 2',
        routingOrder: 4,
        name: 'Rep 2',
        email: 'SHARED@example.test',
        phone: null,
        deliveryMode: 'email',
        requireEmailOtp: false,
      },
      {
        roleKey: 'cc2',
        signerRole: 'cc',
        roleLabel: 'CC Only',
        routingOrder: 5,
        name: 'Observer',
        email: 'observer@example.test',
        phone: null,
        deliveryMode: 'email',
        requireEmailOtp: false,
      },
    ]);
    expect(map.get('boss@example.test')?.roleKey).toBe('r1');
    expect(map.has('shared@example.test')).toBe(false);
    expect(map.has('observer@example.test')).toBe(false);
  });

  it('ignores inferred quote price when sourceKind is explicitly non-quote (#13727)', () => {
    const standalone = buildDeterministicSignFlowDraftPayload({
      payload: {
        sourceEnvelopeId: '01900000-0000-7000-8000-000000000050',
        sourceKind: 'standalone',
      },
      sourceEnvelopeStatus: 'completed',
      sourceEnvelopeSourceKind: 'crm_quote',
      sourceEnvelopeSourceId: '01900000-0000-7000-8000-000000000070',
      quoteTotal: '50000000',
      quoteCurrency: 'VND',
      quoteIsExplicit: false,
    });
    expect(standalone.sourceKind).toBe('standalone');
    expect(standalone.contractValue).toBeNull();
    expect(standalone.currency).toBeNull();

    const order = buildDeterministicSignFlowDraftPayload({
      payload: {
        sourceEnvelopeId: '01900000-0000-7000-8000-000000000050',
        sourceKind: 'crm_order',
        salesOrderId: '01900000-0000-7000-8000-000000000080',
      },
      sourceEnvelopeStatus: 'completed',
      sourceEnvelopeSourceKind: 'crm_quote',
      sourceEnvelopeSourceId: '01900000-0000-7000-8000-000000000070',
      quoteTotal: '50000000',
      quoteCurrency: 'VND',
      quoteIsExplicit: true,
    });
    expect(order.sourceKind).toBe('crm_order');
    expect(order.contractValue).toBeNull();
    expect(order.currency).toBeNull();

    const inferredOrder = buildDeterministicSignFlowDraftPayload({
      payload: {
        sourceEnvelopeId: '01900000-0000-7000-8000-000000000050',
        salesOrderId: '01900000-0000-7000-8000-000000000080',
      },
      sourceEnvelopeStatus: 'completed',
      sourceEnvelopeSourceKind: 'crm_quote',
      sourceEnvelopeSourceId: '01900000-0000-7000-8000-000000000070',
      quoteTotal: '50000000',
      quoteCurrency: 'VND',
      quoteIsExplicit: false,
    });
    expect(inferredOrder.sourceKind).toBe('crm_order');
    expect(inferredOrder.contractValue).toBeNull();
    expect(inferredOrder.currency).toBeNull();

    // Omitting sourceKind/quoteId/salesOrderId still allows fallback quote price when dealAmount is absent.
    const inferred = buildDeterministicSignFlowDraftPayload({
      payload: {
        sourceEnvelopeId: '01900000-0000-7000-8000-000000000050',
      },
      sourceEnvelopeStatus: 'completed',
      sourceEnvelopeSourceKind: 'crm_quote',
      sourceEnvelopeSourceId: '01900000-0000-7000-8000-000000000070',
      quoteTotal: '50000000',
      quoteCurrency: 'VND',
      quoteIsExplicit: false,
    });
    expect(inferred.sourceKind).toBe('standalone');
    expect(inferred.contractValue).toBe('50000000');
    expect(inferred.currency).toBe('VND');
  });
});
