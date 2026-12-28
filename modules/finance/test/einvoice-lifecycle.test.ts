// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { sha256Hex, type RetainedLifecycleRecord } from '@ludy/einvoice';
import {
  EINVOICE_LIFECYCLE_EXPORT_BLOCKED_CODE,
  evaluateLifecycleExportGate,
  lifecycleMatchKey,
} from '../src/domain/einvoice-lifecycle.ts';
import { mergeLifecycleSnapshotBatch } from '../src/einvoice-lifecycle.ts';

describe('e-invoice lifecycle export guard (Wave 32-1, #13399)', () => {
  const ENTITY_A = '11111111-1111-4111-8111-111111111111';
  const ENTITY_B = '22222222-2222-4222-8222-222222222222';

  it('blocks PMKT export with high-severity finding when cancelled or replaced invoice is still approved/posted', () => {
    const result = evaluateLifecycleExportGate(
      [
        {
          documentId: 'doc-cancelled',
          voucherNo: 'MH00001',
          legalEntityId: ENTITY_A,
          direction: 'purchase',
          sellerTaxCode: '9900000010',
          invoiceSeries: '1C26TAA',
          invoiceNumber: '0000010',
          amount: '10800000.25',
          approvedOrPosted: true,
        },
        {
          documentId: 'doc-replaced',
          voucherNo: 'MH00002',
          legalEntityId: ENTITY_A,
          direction: 'purchase',
          sellerTaxCode: '9900000010-001',
          invoiceSeries: 'C26TAA',
          invoiceNumber: '11',
          amount: '5500000.75',
          approvedOrPosted: true,
        },
        {
          documentId: 'doc-adjusted',
          voucherNo: 'MH00003',
          legalEntityId: ENTITY_A,
          direction: 'purchase',
          sellerTaxCode: '9900000010',
          invoiceSeries: 'C26TAA',
          invoiceNumber: '12',
          amount: '2000000',
          approvedOrPosted: true,
        },
        {
          documentId: 'doc-voided-already',
          voucherNo: 'MH00004',
          legalEntityId: ENTITY_A,
          direction: 'purchase',
          sellerTaxCode: '9900000010',
          invoiceSeries: 'C26TAA',
          invoiceNumber: '13',
          amount: '9999999',
          approvedOrPosted: true,
          voidedOrReversed: true,
        },
      ],
      [
        {
          legalEntityId: ENTITY_A,
          sellerTaxCode: '9900000010',
          invoiceSeries: 'C26TAA',
          invoiceNumber: '10',
          status: 'cancelled',
        },
        {
          legalEntityId: ENTITY_A,
          sellerTaxCode: '9900000010-001',
          invoiceSeries: 'C26TAA',
          invoiceNumber: '0000011',
          status: 'replaced',
        },
        {
          legalEntityId: ENTITY_A,
          sellerTaxCode: '9900000010',
          invoiceSeries: 'C26TAA',
          invoiceNumber: '12',
          status: 'adjusted_original',
        },
        {
          legalEntityId: ENTITY_A,
          sellerTaxCode: '9900000010',
          invoiceSeries: 'C26TAA',
          invoiceNumber: '13',
          status: 'cancelled',
        },
      ],
    );

    expect(result.blocked).toBe(true);
    expect(result.checkedVoucherCount).toBe(3);
    expect(result.blockingFindings).toHaveLength(2);
    expect(result.blockingFindings[0]).toMatchObject({
      code: EINVOICE_LIFECYCLE_EXPORT_BLOCKED_CODE,
      severity: 'high',
      blocking: true,
      documentId: 'doc-cancelled',
      lifecycleStatus: 'cancelled',
    });
    expect(result.blockingFindings[1]).toMatchObject({
      code: EINVOICE_LIFECYCLE_EXPORT_BLOCKED_CODE,
      severity: 'high',
      blocking: true,
      documentId: 'doc-replaced',
      lifecycleStatus: 'replaced',
    });
    expect(result.blockedTotalAmount).toBe('16300001');
  });

  it('keeps lifecycle blocks isolated by legalEntityId', () => {
    const result = evaluateLifecycleExportGate(
      [
        {
          documentId: 'doc-entity-b',
          voucherNo: 'MH00010',
          legalEntityId: ENTITY_B,
          direction: 'purchase',
          sellerTaxCode: '9900000010',
          invoiceSeries: 'C26TAA',
          invoiceNumber: '10',
          amount: '1000000',
          approvedOrPosted: true,
        },
      ],
      [
        {
          legalEntityId: ENTITY_A,
          sellerTaxCode: '9900000010',
          invoiceSeries: 'C26TAA',
          invoiceNumber: '10',
          status: 'cancelled',
        },
      ],
    );
    expect(result.blocked).toBe(false);
    expect(result.blockingFindings).toHaveLength(0);
  });

  it('merges documentId-linked and key-matched lifecycle records monotonically', () => {
    const result = evaluateLifecycleExportGate(
      [
        {
          documentId: 'doc-stale',
          voucherNo: 'MH00099',
          legalEntityId: ENTITY_A,
          direction: 'purchase',
          sellerTaxCode: '9900000010',
          invoiceSeries: '1C26TAA',
          invoiceNumber: '0000099',
          amount: '3000000',
          approvedOrPosted: true,
        },
      ],
      [
        {
          documentId: 'doc-stale',
          legalEntityId: ENTITY_A,
          sellerTaxCode: '9900000010',
          invoiceSeries: 'C26TAA',
          invoiceNumber: '99',
          status: 'active',
        },
        {
          legalEntityId: ENTITY_A,
          sellerTaxCode: '9900000010',
          invoiceSeries: 'C26TAA',
          invoiceNumber: '0000099',
          status: 'cancelled',
        },
      ],
    );
    expect(result.blocked).toBe(true);
    expect(result.blockingFindings[0]?.lifecycleStatus).toBe('cancelled');
  });

  it('merges loose-key unique-seller cancelled record even when documentId-linked record is active', () => {
    const result = evaluateLifecycleExportGate(
      [
        {
          documentId: 'doc-no-mst',
          voucherNo: 'MH00101',
          legalEntityId: ENTITY_A,
          direction: 'purchase',
          sellerTaxCode: null,
          invoiceSeries: 'C26TAA',
          invoiceNumber: '101',
          amount: '1500000',
          approvedOrPosted: true,
        },
      ],
      [
        {
          documentId: 'doc-no-mst',
          legalEntityId: ENTITY_A,
          sellerTaxCode: '9900000010',
          invoiceSeries: 'C26TAA',
          invoiceNumber: '101',
          status: 'active',
        },
        {
          legalEntityId: ENTITY_A,
          sellerTaxCode: '9900000010',
          invoiceSeries: 'C26TAA',
          invoiceNumber: '0000101',
          status: 'cancelled',
        },
      ],
    );
    expect(result.blocked).toBe(true);
    expect(result.blockingFindings[0]?.lifecycleStatus).toBe('cancelled');
  });

  it('merges lifecycle batches monotonically without mutating retained raw XML bytes', () => {
    const originalXml = new TextEncoder().encode('<HDon><SHDon>1</SHDon></HDon>');
    const replacementXml = new TextEncoder().encode('<HDon><SHDon>1</SHDon><New>true</New></HDon>');
    const key = lifecycleMatchKey(ENTITY_A, '9900000010', 'C26TAA', '0000001');
    const existing = new Map<string, RetainedLifecycleRecord>([
      [
        key,
        {
          provider: 'viettel_sinvoice',
          providerRef: 'ref-1',
          sellerTaxCode: '9900000010',
          templateNo: '1',
          symbol: 'C26TAA',
          number: '0000001',
          issueDate: '2026-12-01',
          currency: 'VND',
          subtotal: '1000000',
          vatAmount: '80000',
          total: '1080000',
          status: 'replaced',
          rawStatus: 'replaced',
          rawXmlBytes: originalXml,
          rawXmlSha256: sha256Hex(originalXml),
          updatedAt: '2026-12-01T00:00:00Z',
        },
      ],
    ]);

    const merged = mergeLifecycleSnapshotBatch(
      existing,
      [
        {
          provider: 'viettel_sinvoice',
          providerRef: 'ref-1',
          sellerTaxCode: '9900000010',
          templateNo: '1',
          symbol: 'C26TAA',
          number: '1',
          issueDate: '2026-12-01',
          currency: 'VND',
          subtotal: '1000000',
          vatAmount: '80000',
          total: '1080000',
          status: 'active',
          rawStatus: '1',
          rawXmlBytes: replacementXml,
          updatedAt: '2026-12-02T00:00:00Z',
        },
      ],
      ENTITY_A,
    );

    const updated = merged.records.get(key)!;
    expect(updated.status).toBe('replaced');
    expect(updated.rawXmlSha256).toBe(sha256Hex(originalXml));
    expect(merged.results[0]?.downgradedIgnored).toBe(true);
    expect(merged.results[0]?.xmlPreserved).toBe(true);
  });
});
