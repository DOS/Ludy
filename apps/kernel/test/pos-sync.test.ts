// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for apps/kernel/src/pos-sync.ts (Wave 39-5, Refs #13903):
// CredentialBroker sealing/opening, tenant isolation, decimal.js reconciliation preview,
// balanced double-entry draft lines, Decree 117/252 withholding warnings, and zero auto-posting.
import { describe, expect, it } from 'vitest';
import { CredentialVault, generateVaultKey, parseVaultKey } from '@ludy/kernel-runtime';
import { money } from '@ludy/l10n-vn';
import {
  buildPosReconciliationPreview,
  openPosChannelCredentials,
  preparePosChannelConnection,
  syncPosConnectionPeriod,
  testPosConnection,
  type PosChannelConnectionRecord,
} from '../src/pos-sync.ts';

function makeBroker() {
  return new CredentialVault([parseVaultKey(generateVaultKey())]);
}

function toRecord(orgId: string, id: string, meta: ReturnType<typeof preparePosChannelConnection>): PosChannelConnectionRecord {
  return {
    id,
    orgId,
    provider: meta.provider,
    externalAccountId: meta.externalAccountId,
    displayName: meta.displayName,
    status: 'active',
    sealed: {
      keyId: meta.credential.keyId,
      envelope: Buffer.from(meta.credential.envelope, 'base64'),
    },
  };
}

describe('pos-sync kernel orchestration', () => {
  it('seals and opens POS credentials through CredentialBroker with strict tenant isolation', () => {
    const broker = makeBroker();
    const meta = preparePosChannelConnection({
      broker,
      orgId: '11111111-1111-4111-8111-111111111111',
      credentials: {
        platform: 'sapo',
        storeDomain: 'Demo-Store.MYSAPO.NET',
        accessToken: 'sapo-secret-token-xyz',
      },
    });
    expect(meta.provider).toBe('pos_sapo');
    expect(meta.externalAccountId).toBe('sapo:demo-store.mysapo.net');
    expect(meta.scopes).toEqual(['read_only']);
    expect(JSON.stringify(meta)).not.toContain('sapo-secret-token-xyz');

    const record = toRecord('11111111-1111-4111-8111-111111111111', 'conn-1', meta);
    const opened = openPosChannelCredentials({
      broker,
      orgId: '11111111-1111-4111-8111-111111111111',
      connection: record,
    });
    expect(opened.platform).toBe('sapo');

    expect(() =>
      openPosChannelCredentials({
        broker,
        orgId: '22222222-2222-4222-8222-222222222222',
        connection: record,
      }),
    ).toThrow(/Cross-tenant/i);
  });

  it('builds balanced draft journal proposals with decimal.js and Decree 252 withholding warnings', () => {
    const { preview, withholding } = buildPosReconciliationPreview(
      {
        orgId: '11111111-1111-4111-8111-111111111111',
        periodYm: '2026-12',
        platform: 'kiotviet',
        provider: 'pos_kiotviet',
        sourceChannel: 'pos_open_api',
        readOnly: true,
        autoPosted: false,
        pagesFetched: 1,
        truncated: false,
        skippedOrderCount: 0,
        orderCount: 1,
        grossRevenue: '9007199254740993.00',
        returnsAndDiscounts: '1000.00',
        netRevenue: '9007199254739993.00',
        platformFees: '2000.00',
        shippingFees: '500.00',
        netPayout: '9007199254737493.00',
        totalCodAmount: '0.00',
        currencyCode: 'VND',
        sourceDocumentId: 'doc-1',
        filename: 'kiotviet-api-2026-12.json',
        syncedAt: '2026-12-30T00:00:00.000Z',
        orders: [],
        warnings: [],
      },
      {
        sellerKind: 'company',
        settlementDate: '2026-12-30',
        platformWithheldVat: '10000',
        platformWithheldPit: '5000',
        bankNetReceived: '9007199254722493.00',
      },
    );

    expect(preview.status).toBe('draft_proposal');
    expect(preview.readOnly).toBe(true);
    expect(preview.autoPosted).toBe(false);
    expect(preview.inventoryMutated).toBe(false);
    expect(preview.posWritesPerformed).toBe(0);
    expect(preview.requiresHumanApproval).toBe(true);
    expect(preview.doubleTaxWarning).toBe(true);
    expect(preview.falseShortfallSuppressed).toBe(true);
    expect(preview.netPayout).toBe('9007199254722493');
    expect(preview.reconciledVariance).toBe('0');
    expect(withholding.regimePeriod).toBe('decree_252');

    // Verify exact double-entry balance (sum debits === sum credits === netRevenue).
    const totalDebit = preview.draftLines.reduce((acc, l) => acc.plus(money(l.debit)), money('0'));
    const totalCredit = preview.draftLines.reduce((acc, l) => acc.plus(money(l.credit)), money('0'));
    expect(totalDebit.equals(totalCredit)).toBe(true);
    expect(totalDebit.equals(money('9007199254739993'))).toBe(true);
  });

  it('runs syncPosConnectionPeriod and testPosConnection end-to-end without auto-posting', async () => {
    const broker = makeBroker();
    const orgId = '11111111-1111-4111-8111-111111111111';
    const meta = preparePosChannelConnection({
      broker,
      orgId,
      credentials: { platform: 'haravan', accessToken: 'hrv-tok-1', shopId: 'shop-123', shopName: 'Demo' },
    });
    expect(meta.externalAccountId).toBe('haravan:shop-123');
    const record = toRecord(orgId, 'conn-hrv', meta);

    const fetchImpl = async (url: string) => {
      if (url.includes('/com/shop.json')) {
        return new Response(
          JSON.stringify({ shop: { id: 'shop-123', myharavan_domain: 'shop-123.myharavan.com' } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          orders: [
            {
              id: 55,
              order_number: '#55',
              created_at: '2026-12-10T10:00:00+07:00',
              total_line_items_price: '250000',
              total_discounts: '0',
              platform_fee: '10000',
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const tested = await testPosConnection({ broker, orgId, connection: record, connectorOptions: { fetchImpl } });
    expect(tested.state).toBe('works');

    const pulled = await syncPosConnectionPeriod({
      broker,
      orgId,
      connection: record,
      periodYm: '2026-12',
      connectorOptions: { fetchImpl },
    });
    expect(pulled.sync.orderCount).toBe(1);
    expect(pulled.preview.autoPosted).toBe(false);
    expect(pulled.preview.netPayout).toBe('240000');
    // Without bankNetReceived, variance stays null instead of self-reconciling to 0.
    expect(pulled.preview.reconciledVariance).toBeNull();
    expect(pulled.preview.falseShortfallSuppressed).toBe(false);

    await expect(
      testPosConnection({
        broker,
        orgId,
        connection: { ...record, status: 'revoked' },
        connectorOptions: { fetchImpl },
      }),
    ).rejects.toThrow(/revoked/i);

    await expect(
      syncPosConnectionPeriod({
        broker,
        orgId,
        connection: { ...record, status: 'revoked' },
        periodYm: '2026-12',
        connectorOptions: { fetchImpl },
      }),
    ).rejects.toThrow(/revoked/i);
  });

  it('rejects negative fees or platform-withheld tax amounts so draft journal lines stay balanced', () => {
    const baseSync = {
      orgId: '11111111-1111-4111-8111-111111111111',
      periodYm: '2026-12',
      platform: 'kiotviet' as const,
      provider: 'pos_kiotviet' as const,
      sourceChannel: 'pos_open_api' as const,
      readOnly: true as const,
      autoPosted: false as const,
      pagesFetched: 1,
      truncated: false,
      skippedOrderCount: 0,
      orderCount: 1,
      grossRevenue: '1000.00',
      returnsAndDiscounts: '0.00',
      netRevenue: '1000.00',
      platformFees: '0.00',
      shippingFees: '0.00',
      netPayout: '1000.00',
      totalCodAmount: '0.00',
      currencyCode: 'VND',
      sourceDocumentId: 'doc-neg',
      filename: 'kiotviet-api-2026-12.json',
      syncedAt: '2026-12-30T00:00:00.000Z',
      orders: [],
      warnings: [],
    };
    expect(() =>
      buildPosReconciliationPreview({ ...baseSync, platformFees: '-50.00' }),
    ).toThrow(/non-negative/i);
    expect(() =>
      buildPosReconciliationPreview(baseSync, { platformWithheldVat: '-100' }),
    ).toThrow(/non-negative/i);
  });
});
