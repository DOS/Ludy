// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it, vi } from 'vitest';
import {
  ACCOUNTING_PARTNER_DIRECTORY_MAX_BYTES,
  ACCOUNTING_PARTNER_DIRECTORY_MAX_PARTNERS,
  PARTNER_API_MAX_LIMIT,
  PARTNER_OFFERED_SCOPES,
  PARTNER_SCOPE_IDS,
  isSafePartnerHttpsUrl,
  parseAccountingPartnerDirectory,
  partnerHttpsUrlProblem,
  zAccountingPartnerDirectory,
  zPartnerAccessAuditRow,
  zPartnerBankLinesResponse,
  zPartnerDocumentRequestCreateInput,
  zPartnerDossiersResponse,
  zPartnerDuration,
  zPartnerGrantView,
  zPartnerJournalProposalCreateInput,
  zPartnerOAuthClientId,
  zPartnerOrgProfileResponse,
  zPartnerProposalsListResponse,
  zPartnerReconciliationProposalCreateInput,
  zPartnerScope,
  zPartnerSyncDeltaResponse,
  zPartnerTaxSnapshotsResponse,
  zPartnerTrialBalanceQuery,
  zPartnerTrialBalanceResponse,
  zPartnerVouchersResponse,
} from '../src/index.ts';

function samplePartner(index = 1) {
  return {
    id: `example-partner-${index}`,
    name: `Example Accounting Partner ${index}`,
    tagline: 'Monthly bookkeeping and tax filing review',
    description: 'Connect your books for monthly review, document requests, and draft adjustment proposals.',
    logoUrl: `https://cdn.example.com/partners/partner-${index}.svg`,
    websiteUrl: `https://partner-${index}.example.com`,
    privacyUrl: `https://partner-${index}.example.com/privacy`,
    supportUrl: `https://partner-${index}.example.com/support`,
    oauthClientId: `https://partner-${index}.example.com/oauth/client-metadata.json`,
    authorizeInitiateUrl: `https://partner-${index}.example.com/connect/ludy`,
    localizationPacks: ['vn'] as const,
    countryCodes: ['VN'] as const,
    recommendedScopes: ['finance:partner:read', 'finance:partner:doc-request'] as const,
    defaultDuration: '30d' as const,
    recommended: index === 1,
  };
}

describe('Partner scopes and duration contracts', () => {
  it('exposes the four canonical OAuth 2.1 partner scopes', () => {
    expect(PARTNER_SCOPE_IDS).toEqual([
      'finance:partner:read',
      'finance:partner:dossier',
      'finance:partner:doc-request',
      'finance:partner:propose',
    ]);
    expect(PARTNER_OFFERED_SCOPES).toEqual(PARTNER_SCOPE_IDS);
    for (const scope of PARTNER_SCOPE_IDS) {
      expect(zPartnerScope.safeParse(scope).success).toBe(true);
    }
    expect(zPartnerScope.safeParse('ludy.read').success).toBe(false);
    expect(zPartnerScope.safeParse('finance:partner:post').success).toBe(false);
  });

  it('validates partner grant duration choices', () => {
    expect(zPartnerDuration.safeParse('30d').success).toBe(true);
    expect(zPartnerDuration.safeParse('continuous').success).toBe(true);
    expect(zPartnerDuration.safeParse('90d').success).toBe(false);
  });
});

describe('Strict HTTPS and SSRF URL validation', () => {
  it.each([
    'https://partner.example.com',
    'https://cdn.example.com/partners/logo.svg',
    'https://partner.example.com:8443/connect/ludy?ref=setup',
    'https://93.184.216.34/connect',
    'https://[2001:4860:4860::8888]/connect',
  ])('accepts public HTTPS URL %s', (url) => {
    expect(partnerHttpsUrlProblem(url)).toBeNull();
    expect(isSafePartnerHttpsUrl(url)).toBe(true);
  });

  it.each([
    // Non-HTTPS schemes and WHATWG URL scheme/backslash differentials
    ['http://partner.example.com', 'non-HTTPS http:'],
    ['https:partner.example.com', 'missing double slash'],
    ['https:/partner.example.com', 'single slash'],
    ['https:\\\\@partner.example.com', 'backslash authority bypass'],
    ['https://partner.example.com\\@evil.example.com', 'backslash in authority'],
    ['javascript:alert(1)', 'javascript:'],
    ['data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=', 'data:'],
    ['file:///etc/passwd', 'file:'],
    ['ftp://partner.example.com/file', 'ftp:'],
    // Userinfo / credentials
    ['https://user:pass@partner.example.com', 'user:pass@'],
    ['https://user@partner.example.com', 'user@'],
    ['https://@partner.example.com', 'empty @ userinfo'],
    // Localhost and private DNS suffixes
    ['https://localhost/connect', 'localhost'],
    ['https://localhost./connect', 'localhost trailing dot'],
    ['https://sub.localhost/connect', 'sub.localhost'],
    ['https://printer.local/connect', '.local'],
    ['https://service.internal/connect', '.internal'],
    ['https://router.lan/connect', '.lan'],
    ['https://host.home.arpa/connect', '.home.arpa'],
    ['https://home.arpa/connect', 'bare home.arpa'],
    ['https://metadata/computeMetadata/v1/', 'single-label host'],
    // IPv4 loopback, unspecified, CGNAT, link-local, RFC1918, multicast, broadcast
    ['https://127.0.0.1/connect', '127.0.0.1 loopback'],
    ['https://127.255.0.1/connect', '127.0.0.0/8 loopback'],
    ['https://0.0.0.0/connect', '0.0.0.0 unspecified'],
    ['https://10.0.0.1/connect', '10/8 RFC1918'],
    ['https://100.64.0.1/connect', '100.64/10 CGNAT'],
    ['https://169.254.169.254/latest/meta-data/', '169.254/16 link-local metadata'],
    ['https://172.16.0.1/connect', '172.16/12 RFC1918 low'],
    ['https://172.31.255.254/connect', '172.16/12 RFC1918 high'],
    ['https://192.168.1.1/connect', '192.168/16 RFC1918'],
    ['https://224.0.0.1/connect', 'multicast'],
    ['https://255.255.255.255/connect', 'broadcast'],
    // Alternate IPv4 encodings canonicalized by WHATWG URL
    ['https://2130706433/connect', 'decimal 127.0.0.1'],
    ['https://0x7f000001/connect', 'hex 127.0.0.1'],
    ['https://0177.0.0.1/connect', 'octal 127.0.0.1'],
    // IPv6 loopback, unspecified, link-local, ULA, multicast, IPv4-mapped/NAT64/6to4
    ['https://[::1]/connect', 'IPv6 ::1 loopback'],
    ['https://[::]/connect', 'IPv6 :: unspecified'],
    ['https://[fe80::1]/connect', 'IPv6 fe80::/10 link-local'],
    ['https://[febf::1]/connect', 'IPv6 fe80::/10 upper bound'],
    ['https://[fc00::1]/connect', 'IPv6 fc00::/7 ULA low'],
    ['https://[fd12:3456:789a::1]/connect', 'IPv6 fd00::/8 ULA'],
    ['https://[ff02::1]/connect', 'IPv6 multicast'],
    ['https://[::ffff:127.0.0.1]/connect', 'IPv4-mapped loopback'],
    ['https://[::ffff:10.0.0.1]/connect', 'IPv4-mapped 10/8'],
    ['https://[::ffff:169.254.169.254]/connect', 'IPv4-mapped metadata'],
    ['https://[::ffff:192.168.1.10]/connect', 'IPv4-mapped 192.168/16'],
    ['https://[::ffff:172.16.0.5]/connect', 'IPv4-mapped 172.16/12'],
    ['https://[64:ff9b::127.0.0.1]/connect', 'NAT64 loopback'],
    ['https://[64:ff9b:1::7f00:1]/connect', 'NAT64 local-use RFC 8215'],
    ['https://[2001:0000:4136:e378:8000:63bf:3fff:fdd2]/connect', 'Teredo 2001::/32'],
    ['https://[2002:7f00:0001::1]/connect', '6to4 loopback'],
    ['https://127.0.0.1.1/connect', 'all-numeric TLD'],
    // Malformed / whitespace
    ['not-a-url', 'malformed'],
    ['https://partner.example.com/path with space', 'whitespace'],
  ])('rejects unsafe URL %s (%s)', (url) => {
    expect(isSafePartnerHttpsUrl(url)).toBe(false);
    expect(partnerHttpsUrlProblem(url)).not.toBeNull();
  });

  it('validates oauthClientId as either a safe HTTPS CIMD URL or opaque DCR id', () => {
    expect(zPartnerOAuthClientId.safeParse('https://partner.example.com/oauth/client-metadata.json').success).toBe(true);
    expect(zPartnerOAuthClientId.safeParse('dcr_client_0190a3c4').success).toBe(true);
    expect(zPartnerOAuthClientId.safeParse('http://partner.example.com/oauth/client-metadata.json').success).toBe(false);
    expect(zPartnerOAuthClientId.safeParse('https://127.0.0.1/oauth/client-metadata.json').success).toBe(false);
    expect(zPartnerOAuthClientId.safeParse('javascript:alert(1)').success).toBe(false);
  });
});

describe('parseAccountingPartnerDirectory', () => {
  it('returns an empty directory silently when unset or blank', () => {
    const onWarn = vi.fn();
    expect(parseAccountingPartnerDirectory(undefined, onWarn)).toEqual({ version: 1, partners: [] });
    expect(parseAccountingPartnerDirectory(null, onWarn)).toEqual({ version: 1, partners: [] });
    expect(parseAccountingPartnerDirectory('', onWarn)).toEqual({ version: 1, partners: [] });
    expect(parseAccountingPartnerDirectory('   \n\t  ', onWarn)).toEqual({ version: 1, partners: [] });
    expect(onWarn).not.toHaveBeenCalled();
  });

  it('parses a valid directory payload with multiple entries', () => {
    const onWarn = vi.fn();
    const raw = JSON.stringify({
      version: 1,
      partners: [samplePartner(1), samplePartner(2)],
    });
    const parsed = parseAccountingPartnerDirectory(raw, onWarn);
    expect(onWarn).not.toHaveBeenCalled();
    expect(parsed.version).toBe(1);
    expect(parsed.partners).toHaveLength(2);
    expect(parsed.partners[0]?.id).toBe('example-partner-1');
    expect(parsed.partners[0]?.recommended).toBe(true);
    expect(parsed.partners[1]?.recommended).toBe(false);
  });

  it('enforces the 32 KB UTF-8 byte cap and falls back safely', () => {
    const onWarn = vi.fn();
    // Multibyte UTF-8 character 'ế' (U+1EBF, 3 bytes) pushes UTF-8 byte length past 32 KB while char length stays under 32,768.
    const filler = 'ế'.repeat(Math.ceil(ACCOUNTING_PARTNER_DIRECTORY_MAX_BYTES / 3) + 100);
    const oversized = JSON.stringify({ version: 1, partners: [{ ...samplePartner(1), description: filler }] });
    expect(oversized.length).toBeLessThan(ACCOUNTING_PARTNER_DIRECTORY_MAX_BYTES);
    expect(new TextEncoder().encode(oversized).byteLength).toBeGreaterThan(ACCOUNTING_PARTNER_DIRECTORY_MAX_BYTES);

    const parsed = parseAccountingPartnerDirectory(oversized, onWarn);
    expect(parsed).toEqual({ version: 1, partners: [] });
    expect(onWarn).toHaveBeenCalledTimes(1);
    expect(onWarn.mock.calls[0]?.[0]).toContain('32768');
  });

  it('enforces the 20-partner entry cap', () => {
    const onWarn = vi.fn();
    const twenty = Array.from({ length: ACCOUNTING_PARTNER_DIRECTORY_MAX_PARTNERS }, (_, i) => samplePartner(i + 1));
    const okRaw = JSON.stringify({ version: 1, partners: twenty });
    expect(new TextEncoder().encode(okRaw).byteLength).toBeLessThanOrEqual(ACCOUNTING_PARTNER_DIRECTORY_MAX_BYTES);
    expect(parseAccountingPartnerDirectory(okRaw, onWarn).partners).toHaveLength(ACCOUNTING_PARTNER_DIRECTORY_MAX_PARTNERS);
    expect(onWarn).not.toHaveBeenCalled();

    const twentyOne = [...twenty, samplePartner(21)];
    const tooManyRaw = JSON.stringify({ version: 1, partners: twentyOne });
    expect(parseAccountingPartnerDirectory(tooManyRaw, onWarn)).toEqual({ version: 1, partners: [] });
    expect(onWarn).toHaveBeenCalledTimes(1);
  });

  it('rejects duplicate partner ids, missing baseline scope, unknown fields, and unsafe URLs', () => {
    const onWarn = vi.fn();
    const dupRaw = JSON.stringify({ version: 1, partners: [samplePartner(1), samplePartner(1)] });
    expect(parseAccountingPartnerDirectory(dupRaw, onWarn)).toEqual({ version: 1, partners: [] });
    expect(onWarn).toHaveBeenCalledTimes(1);

    const dupClientId = {
      version: 1,
      partners: [samplePartner(1), { ...samplePartner(2), oauthClientId: samplePartner(1).oauthClientId }],
    };
    expect(zAccountingPartnerDirectory.safeParse(dupClientId).success).toBe(false);

    const noReadScope = {
      version: 1,
      partners: [{ ...samplePartner(1), recommendedScopes: ['finance:partner:dossier'] }],
    };
    expect(zAccountingPartnerDirectory.safeParse(noReadScope).success).toBe(false);

    const unsafeLogo = {
      version: 1,
      partners: [{ ...samplePartner(1), logoUrl: 'https://169.254.169.254/logo.svg' }],
    };
    expect(zAccountingPartnerDirectory.safeParse(unsafeLogo).success).toBe(false);

    const extraField = {
      version: 1,
      partners: [{ ...samplePartner(1), injected: true }],
    };
    expect(zAccountingPartnerDirectory.safeParse(extraField).success).toBe(false);
  });

  it('falls back safely with warning on malformed JSON or wrong schema version', () => {
    const onWarn = vi.fn();
    expect(parseAccountingPartnerDirectory('{broken json', onWarn)).toEqual({ version: 1, partners: [] });
    expect(onWarn).toHaveBeenCalledTimes(1);

    const onWarn2 = vi.fn();
    expect(parseAccountingPartnerDirectory(JSON.stringify({ version: 2, partners: [] }), onWarn2)).toEqual({
      version: 1,
      partners: [],
    });
    expect(onWarn2).toHaveBeenCalledTimes(1);
  });
});

describe('Grant, Audit, and /partner/v1/* DTO schemas', () => {
  const uuid1 = '0190a3c4-0000-7000-8000-000000000001';
  const uuid2 = '0190a3c4-0000-7000-8000-000000000002';
  const uuid3 = '0190a3c4-0000-7000-8000-000000000003';
  const isoNow = '2026-12-22T08:00:00Z';

  it('validates partner grant view and access audit row', () => {
    expect(
      zPartnerGrantView.safeParse({
        id: uuid1,
        orgId: uuid2,
        oauthGrantId: 'grant_abc',
        clientId: 'https://partner.example.com/oauth/client-metadata.json',
        clientName: 'Example Partner',
        clientHost: 'partner.example.com',
        directoryPartnerId: 'example-partner-1',
        verifiedDirectoryPartner: true,
        consentedBy: uuid3,
        scopes: ['finance:partner:read', 'finance:partner:dossier'],
        duration: '30d',
        expiresAt: '2027-01-21T08:00:00Z',
        revokedAt: null,
        revokedBy: null,
        lastUsedAt: isoNow,
        createdAt: isoNow,
        updatedAt: isoNow,
      }).success,
    ).toBe(true);

    expect(
      zPartnerAccessAuditRow.safeParse({
        id: uuid1,
        orgId: uuid2,
        grantId: uuid3,
        clientId: 'https://partner.example.com/oauth/client-metadata.json',
        scopeUsed: 'finance:partner:read',
        httpMethod: 'GET',
        endpoint: '/partner/v1/ledger/trial-balance',
        httpStatus: 200,
        requestRef: 'period=2026-12',
        createdAt: isoNow,
      }).success,
    ).toBe(true);
  });

  it('validates read-only /partner/v1/* DTOs and enforces decimal strings for money', () => {
    expect(
      zPartnerOrgProfileResponse.safeParse({
        orgId: uuid1,
        name: 'Example SME Co., Ltd.',
        taxCode: '0312345678',
        countryCode: 'VN',
        localizationPack: 'vn',
        baseCurrency: 'VND',
        accountingStandard: 'tt133',
      }).success,
    ).toBe(true);

    expect(zPartnerTrialBalanceQuery.safeParse({ fromDate: '2026-12-31', toDate: '2026-12-01' }).success).toBe(false);
    expect(zPartnerTrialBalanceQuery.safeParse({ fromDate: '2026-12-01', toDate: '2026-12-31' }).success).toBe(true);

    const validTrialBalance = {
      orgId: uuid1,
      legalEntityId: uuid2,
      fromDate: '2026-12-01',
      toDate: '2026-12-31',
      currency: 'VND',
      lines: [
        {
          accountCode: '1121',
          accountName: 'Cash in bank',
          openingDebit: '150000000',
          openingCredit: '0',
          movementDebit: '50000000',
          movementCredit: '20000000',
          closingDebit: '180000000',
          closingCredit: '0',
        },
      ],
      totals: {
        openingDebit: '150000000',
        openingCredit: '150000000',
        movementDebit: '50000000',
        movementCredit: '50000000',
        closingDebit: '180000000',
        closingCredit: '180000000',
      },
    };
    expect(zPartnerTrialBalanceResponse.safeParse(validTrialBalance).success).toBe(true);

    // JS number for money must be rejected.
    expect(
      zPartnerTrialBalanceResponse.safeParse({
        ...validTrialBalance,
        totals: { ...validTrialBalance.totals, closingDebit: 180000000 },
      }).success,
    ).toBe(false);

    expect(
      zPartnerVouchersResponse.safeParse({
        items: [
          {
            id: uuid1,
            kind: 'sales_invoice',
            voucherNumber: 'INV-2026-0001',
            voucherDate: '2026-12-15',
            legalEntityId: uuid2,
            partyName: 'Sample Customer',
            partyTaxCode: '0101234567',
            currency: 'VND',
            subtotal: '10000000',
            vatTotal: '1000000',
            total: '11000000',
            status: 'posted',
            updatedAt: isoNow,
          },
        ],
        nextCursor: 'cursor_1',
        hasMore: true,
      }).success,
    ).toBe(true);

    expect(
      zPartnerBankLinesResponse.safeParse({
        items: [
          {
            id: uuid1,
            legalEntityId: uuid2,
            bankAccountRef: 'VCB-0011',
            transactionDate: '2026-12-15',
            amount: '11000000.00',
            currency: 'VND',
            description: 'Incoming transfer INV-2026-0001',
            counterpartyName: 'Sample Customer',
            reconciliationStatus: 'matched',
            matchedVoucherIds: [uuid3],
            updatedAt: isoNow,
          },
        ],
        nextCursor: null,
        hasMore: false,
      }).success,
    ).toBe(true);

    expect(
      zPartnerTaxSnapshotsResponse.safeParse({
        items: [
          {
            id: uuid1,
            taxType: 'vat',
            period: '2026-Q4',
            currency: 'VND',
            taxableBase: '100000000',
            outputTax: '10000000',
            inputTax: '4000000',
            netPayable: '6000000',
            calculatedAt: isoNow,
          },
          {
            id: uuid2,
            taxType: 'cit',
            period: '2026-Q4',
            currency: 'VND',
            taxableBase: null,
            outputTax: '2000000',
            inputTax: '0',
            netPayable: '2000000',
            calculatedAt: isoNow,
          },
        ],
        nextCursor: null,
        hasMore: false,
      }).success,
    ).toBe(true);

    // JS number for nullable taxableBase must still be rejected.
    expect(
      zPartnerTaxSnapshotsResponse.safeParse({
        items: [
          {
            id: uuid1,
            taxType: 'vat',
            period: '2026-Q4',
            currency: 'VND',
            taxableBase: 100000000,
            outputTax: '10000000',
            inputTax: '4000000',
            netPayable: '6000000',
            calculatedAt: isoNow,
          },
        ],
        nextCursor: null,
        hasMore: false,
      }).success,
    ).toBe(false);

    expect(
      zPartnerSyncDeltaResponse.safeParse({
        events: [
          {
            cursor: '0000000001',
            entityType: 'voucher',
            entityId: uuid1,
            changeType: 'created',
            occurredAt: isoNow,
          },
        ],
        nextCursor: '0000000001',
        hasMore: false,
      }).success,
    ).toBe(true);

    expect(
      zPartnerDossiersResponse.safeParse({
        items: [
          {
            id: uuid1,
            legalEntityId: uuid2,
            periodLabel: '2026-Q4',
            fromDate: '2026-10-01',
            toDate: '2026-12-31',
            readinessStatus: 'ready',
            documentCount: 42,
            manifestUrl: 'https://storage.example.com/dossiers/manifest.json',
            manifestExpiresAt: isoNow,
            generatedAt: isoNow,
          },
        ],
        nextCursor: null,
        hasMore: false,
      }).success,
    ).toBe(true);
  });

  it('validates partner write DTOs (document requests, journal and reconciliation proposals)', () => {
    expect(
      zPartnerDocumentRequestCreateInput.safeParse({
        idempotencyKey: 'req-2026-12-001',
        legalEntityId: uuid1,
        bankLineIds: [uuid2, uuid3],
        recipientName: 'Org Finance Owner',
        recipientEmail: 'owner@example.com',
        dueDate: '2026-12-30',
        note: 'Missing VAT invoice for bank transfer',
      }).success,
    ).toBe(true);

    // Duplicate bankLineIds rejected (case-insensitive UUID comparison)
    expect(
      zPartnerDocumentRequestCreateInput.safeParse({
        idempotencyKey: 'req-2026-12-001',
        legalEntityId: uuid1,
        bankLineIds: [uuid2, uuid2.toUpperCase()],
        recipientName: 'Org Finance Owner',
      }).success,
    ).toBe(false);

    expect(
      zPartnerJournalProposalCreateInput.safeParse({
        idempotencyKey: 'prop-2026-12-001',
        legalEntityId: uuid1,
        entryDate: '2026-12-20',
        currency: 'VND',
        description: 'Month-end accrual adjustment',
        lines: [
          { lineNo: 1, accountCode: '6422', debit: '5000000', credit: '0', memo: 'Expense accrual' },
          { lineNo: 2, accountCode: '335', debit: '0', credit: '5000000', memo: 'Accrued payable' },
        ],
      }).success,
    ).toBe(true);

    // Line with both debit and credit positive is rejected
    expect(
      zPartnerJournalProposalCreateInput.safeParse({
        idempotencyKey: 'prop-2026-12-002',
        entryDate: '2026-12-20',
        currency: 'VND',
        description: 'Invalid line',
        lines: [
          { lineNo: 1, accountCode: '6422', debit: '5000000', credit: '5000000', memo: 'Both sides' },
          { lineNo: 2, accountCode: '335', debit: '0', credit: '5000000', memo: 'Credit' },
        ],
      }).success,
    ).toBe(false);

    // Duplicate lineNo values are rejected
    expect(
      zPartnerJournalProposalCreateInput.safeParse({
        idempotencyKey: 'prop-2026-12-003',
        entryDate: '2026-12-20',
        currency: 'VND',
        description: 'Duplicate lineNo',
        lines: [
          { lineNo: 1, accountCode: '6422', debit: '5000000', credit: '0', memo: 'Debit' },
          { lineNo: 1, accountCode: '335', debit: '0', credit: '5000000', memo: 'Credit' },
        ],
      }).success,
    ).toBe(false);

    expect(
      zPartnerReconciliationProposalCreateInput.safeParse({
        idempotencyKey: 'recon-2026-12-001',
        bankLineId: uuid1,
        voucherId: uuid2,
        matchedAmount: '11000000',
        currency: 'VND',
        note: 'Exact amount and invoice reference match',
      }).success,
    ).toBe(true);

    // Zero matchedAmount rejected
    expect(
      zPartnerReconciliationProposalCreateInput.safeParse({
        idempotencyKey: 'recon-2026-12-002',
        bankLineId: uuid1,
        voucherId: uuid2,
        matchedAmount: '0',
        currency: 'VND',
      }).success,
    ).toBe(false);

    expect(
      zPartnerProposalsListResponse.safeParse({
        items: [
          {
            id: uuid1,
            kind: 'journal',
            status: 'pending_approval',
            legalEntityId: uuid2,
            summary: 'Month-end accrual adjustment',
            currency: 'VND',
            totalAmount: '5000000',
            reviewerNote: null,
            createdAt: isoNow,
            decidedAt: null,
          },
        ],
        nextCursor: null,
        hasMore: false,
      }).success,
    ).toBe(true);

    expect(PARTNER_API_MAX_LIMIT).toBe(100);
  });
});
