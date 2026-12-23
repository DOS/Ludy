// SPDX-License-Identifier: AGPL-3.0-only
// Accounting Partner Connect Slice 3 Settings card tests (#11761, Refs #11267, ADR-0070):
// verifies neutral empty state when ACCOUNTING_PARTNER_DIRECTORY_JSON is unset, configured directory cards,
// active/ended grant lists, 1-click revoke button accessibility, and owner/admin gating.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { AccountingPartnerDirectory, PartnerAuditListItem, PartnerGrantListItem } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';

const qcHolder = vi.hoisted(() => ({ current: null as unknown as QueryClient }));
const configHolder = vi.hoisted(() => ({ mcpEnabled: true }));
const auditFetchHolder = vi.hoisted(() => ({
  calls: [] as Array<{ grantId?: string; limit?: number } | undefined>,
  rows: [] as PartnerAuditListItem[],
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ mcpEnabled: configHolder.mcpEnabled }),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  qcHolder.current = new QC({
    defaultOptions: {
      queries: { staleTime: Number.POSITIVE_INFINITY },
    },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (arg?: { input?: { grantId?: string; limit?: number } }) => ({
            queryKey: path[1] === 'partnerAuditList' && arg?.input !== undefined ? [...path, arg.input] : path,
            queryFn: () => {
              if (path[1] === 'partnerAuditList') {
                auditFetchHolder.calls.push(arg?.input);
                return Promise.resolve(auditFetchHolder.rows);
              }
              return Promise.reject(new Error('not fetched'));
            },
          });
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve(undefined) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: qcHolder.current,
    errorMessage: String,
  };
});

const {
  AccountingPartnerSettingsCard,
  PARTNER_AUDIT_CSV_HEADERS,
  PARTNER_AUDIT_EXPORT_LIMIT,
  buildPartnerAuditCsv,
  daysUntilGrantExpiry,
  downloadPartnerAuditCsv,
  escapePartnerAuditCsvCell,
  exportPartnerAuditCsvRows,
  fetchPartnerAuditForExport,
  isPartnerGrantActive,
  isPartnerGrantExpiringSoon,
  partnerAuditCsvFilename,
} = await import('../src/components/finance/accounting-partner-settings-card.tsx');

const MEMBERS = [{ userId: '00000000-0000-4000-8000-000000000001', displayName: 'Minh Owner', email: 'owner@acme.test' }];

function renderCard(opts: {
  canManage: boolean;
  directory: AccountingPartnerDirectory;
  grants?: PartnerGrantListItem[] | undefined;
  audit?: PartnerAuditListItem[] | undefined;
  defaultAuditOpen?: boolean | undefined;
  nowMs?: number | undefined;
  locale?: 'vi' | 'en' | undefined;
}): string {
  const qc = qcHolder.current;
  qc.clear();
  qc.setQueryData(['financePartnerConnect', 'partnerDirectory'], opts.directory);
  if (opts.grants) {
    qc.setQueryData(['financePartnerConnect', 'partnerGrantList'], opts.grants);
  }
  if (opts.audit) {
    qc.setQueryData(['financePartnerConnect', 'partnerAuditList', { limit: 50 }], opts.audit);
  }
  const locale = opts.locale ?? 'vi';
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        <AccountingPartnerSettingsCard
          canManage={opts.canManage}
          members={MEMBERS}
          defaultAuditOpen={opts.defaultAuditOpen}
          nowMs={opts.nowMs}
        />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('AccountingPartnerSettingsCard (#11761)', () => {
  it('classifies active, revoked, and expired grants accurately', () => {
    const now = Date.parse('2026-12-22T12:00:00Z');
    expect(isPartnerGrantActive({ revokedAt: null, expiresAt: null }, now)).toBe(true);
    expect(isPartnerGrantActive({ revokedAt: null, expiresAt: '2027-01-21T12:00:00Z' }, now)).toBe(true);
    expect(isPartnerGrantActive({ revokedAt: null, expiresAt: '2026-12-22T11:59:59Z' }, now)).toBe(false);
    expect(isPartnerGrantActive({ revokedAt: '2026-12-22T10:00:00Z', expiresAt: null }, now)).toBe(false);
  });

  it('renders a vendor-neutral empty state when ACCOUNTING_PARTNER_DIRECTORY_JSON is unset', () => {
    configHolder.mcpEnabled = true;
    const html = renderCard({
      canManage: true,
      directory: { version: 1, partners: [] },
      grants: [],
      locale: 'vi',
    });
    expect(html).toContain('data-testid="accounting-partner-directory-empty"');
    expect(html).toContain('/.well-known/oauth-protected-resource/partner');
    expect(html).not.toContain('data-testid="accounting-partner-directory-card"');
    expect(html.toLowerCase()).not.toContain('an nhan');
    expect(html).not.toContain('Hỏi Ly');
    expect(html).not.toContain('lg:grid-cols-2');

    configHolder.mcpEnabled = false;
    try {
      const disabledHtml = renderCard({
        canManage: true,
        directory: { version: 1, partners: [] },
        grants: [],
        locale: 'en',
      });
      expect(disabledHtml).toContain('OAuth 2.1 partner connect is not enabled');
      expect(disabledHtml).not.toContain('/.well-known/oauth-protected-resource/partner');
    } finally {
      configHolder.mcpEnabled = true;
    }
  });

  it('renders configured directory cards and active/ended grants with accessible revoke buttons', () => {
    const html = renderCard({
      canManage: true,
      directory: {
        version: 1,
        partners: [
          {
            id: 'example-cpa',
            name: 'Example Accounting Partner',
            tagline: 'Monthly bookkeeping and review',
            description: 'Connect your books over OAuth 2.1.',
            logoUrl: 'https://cdn.example.com/logo.svg',
            websiteUrl: 'https://partner.example.com',
            privacyUrl: 'https://partner.example.com/privacy',
            supportUrl: 'https://partner.example.com/support',
            oauthClientId: 'https://partner.example.com/oauth/client-metadata.json',
            authorizeInitiateUrl: 'https://partner.example.com/connect/ludy',
            localizationPacks: ['vn'],
            countryCodes: ['VN'],
            recommendedScopes: ['finance:partner:read', 'finance:partner:dossier'],
            defaultDuration: '30d',
            recommended: true,
          },
        ],
      },
      grants: [
        {
          id: '00000000-0000-4000-8000-000000000101',
          consentedBy: MEMBERS[0]!.userId,
          clientId: 'https://partner.example.com/oauth/client-metadata.json',
          clientName: 'Example Accounting Partner',
          directoryPartnerId: 'example-cpa',
          scopes: ['finance:partner:read', 'finance:partner:dossier'],
          createdAt: '2026-12-20T00:00:00Z',
          expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
          lastUsedAt: null,
          revokedAt: null,
          revokedBy: null,
        },
        {
          id: '00000000-0000-4000-8000-000000000102',
          consentedBy: MEMBERS[0]!.userId,
          clientId: 'old-client',
          clientName: 'Old Partner',
          directoryPartnerId: null,
          scopes: ['finance:partner:read'],
          createdAt: '2026-11-01T00:00:00Z',
          expiresAt: null,
          lastUsedAt: '2026-11-15T00:00:00Z',
          revokedAt: '2026-11-20T00:00:00Z',
          revokedBy: MEMBERS[0]!.userId,
        },
      ],
      locale: 'en',
    });

    expect(html).toContain('data-testid="accounting-partner-directory-card"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain('data-testid="accounting-partner-grant-row"');
    expect(html).toContain('aria-label="Revoke Example Accounting Partner"');
    expect(html).toContain('data-testid="accounting-partner-ended-grants"');
    expect(html).toContain('data-testid="accounting-partner-audit-section"');
  });

  it('hides grants and audit sections for non-admin members while keeping directory visible', () => {
    const html = renderCard({
      canManage: false,
      directory: { version: 1, partners: [] },
      locale: 'vi',
    });
    expect(html).not.toContain('data-testid="accounting-partner-grants-section"');
    expect(html).not.toContain('data-testid="accounting-partner-audit-section"');
    expect(html).toContain('data-testid="accounting-partner-directory-section"');
  });

  it('shows neutral OAuth-disabled notice and disables connect CTA on populated directory cards when OAUTH_SERVER=off (#11789)', () => {
    configHolder.mcpEnabled = false;
    try {
      const html = renderCard({
        canManage: true,
        directory: {
          version: 1,
          partners: [
            {
              id: 'example-cpa',
              name: 'Example Accounting Partner',
              tagline: 'Monthly bookkeeping and review',
              description: 'Connect your books over OAuth 2.1.',
              logoUrl: 'https://cdn.example.com/logo.svg',
              websiteUrl: 'https://partner.example.com',
              privacyUrl: 'https://partner.example.com/privacy',
              supportUrl: 'https://partner.example.com/support',
              oauthClientId: 'https://partner.example.com/oauth/client-metadata.json',
              authorizeInitiateUrl: 'https://partner.example.com/connect/ludy',
              localizationPacks: ['vn'],
              countryCodes: ['VN'],
              recommendedScopes: ['finance:partner:read'],
              defaultDuration: '30d',
              recommended: true,
            },
          ],
        },
        grants: [],
        locale: 'en',
      });
      expect(html).toContain('data-testid="accounting-partner-oauth-disabled-notice"');
      expect(html).toContain('OAuth 2.1 partner connect is not enabled');
      expect(html).toContain('data-testid="accounting-partner-directory-card"');
      expect(html).toContain('data-testid="accounting-partner-connect-disabled"');
      expect(html).toContain('disabled=""');
      expect(html).not.toContain('data-testid="accounting-partner-connect-link"');
      expect(html).not.toContain('https://partner.example.com/connect/ludy');
    } finally {
      configHolder.mcpEnabled = true;
    }
  });

  it('evaluates 7-day expiring-soon boundary logic accurately (#12016)', () => {
    const now = Date.parse('2026-12-23T00:00:00Z');
    const dayMs = 86_400_000;

    // Continuous grant (expiresAt === null) never expires soon.
    expect(daysUntilGrantExpiry({ revokedAt: null, expiresAt: null }, now)).toBeNull();
    expect(isPartnerGrantExpiringSoon({ revokedAt: null, expiresAt: null }, now)).toBe(false);

    // Revoked grant does not trigger expiring-soon even if expiresAt is within 7 days.
    expect(
      daysUntilGrantExpiry({ revokedAt: '2026-12-22T00:00:00Z', expiresAt: new Date(now + 2 * dayMs).toISOString() }, now),
    ).toBeNull();
    expect(
      isPartnerGrantExpiringSoon({ revokedAt: '2026-12-22T00:00:00Z', expiresAt: new Date(now + 2 * dayMs).toISOString() }, now),
    ).toBe(false);

    // Already expired or exact boundary at 0 ms remaining.
    expect(daysUntilGrantExpiry({ revokedAt: null, expiresAt: new Date(now - 1000).toISOString() }, now)).toBeNull();
    expect(isPartnerGrantExpiringSoon({ revokedAt: null, expiresAt: new Date(now - 1000).toISOString() }, now)).toBe(false);
    expect(daysUntilGrantExpiry({ revokedAt: null, expiresAt: new Date(now).toISOString() }, now)).toBeNull();
    expect(isPartnerGrantExpiringSoon({ revokedAt: null, expiresAt: new Date(now).toISOString() }, now)).toBe(false);

    // Invalid timestamp or non-finite nowMs fails safe.
    expect(daysUntilGrantExpiry({ revokedAt: null, expiresAt: 'not-a-date' }, now)).toBeNull();
    expect(isPartnerGrantExpiringSoon({ revokedAt: null, expiresAt: 'not-a-date' }, now)).toBe(false);
    expect(daysUntilGrantExpiry({ revokedAt: null, expiresAt: new Date(now + dayMs).toISOString() }, Number.NaN)).toBeNull();
    expect(isPartnerGrantExpiringSoon({ revokedAt: null, expiresAt: new Date(now + dayMs).toISOString() }, Number.NaN)).toBe(false);

    // 1 ms remaining -> 1 day, expiring soon.
    expect(daysUntilGrantExpiry({ revokedAt: null, expiresAt: new Date(now + 1).toISOString() }, now)).toBe(1);
    expect(isPartnerGrantExpiringSoon({ revokedAt: null, expiresAt: new Date(now + 1).toISOString() }, now)).toBe(true);

    // 3 days remaining -> 3 days, expiring soon.
    expect(daysUntilGrantExpiry({ revokedAt: null, expiresAt: new Date(now + 3 * dayMs).toISOString() }, now)).toBe(3);
    expect(isPartnerGrantExpiringSoon({ revokedAt: null, expiresAt: new Date(now + 3 * dayMs).toISOString() }, now)).toBe(true);

    // Exact 7-day boundary -> 7 days, expiring soon.
    expect(daysUntilGrantExpiry({ revokedAt: null, expiresAt: new Date(now + 7 * dayMs).toISOString() }, now)).toBe(7);
    expect(isPartnerGrantExpiringSoon({ revokedAt: null, expiresAt: new Date(now + 7 * dayMs).toISOString() }, now)).toBe(true);

    // 7 days + 1 ms -> 8 days, NOT expiring soon.
    expect(daysUntilGrantExpiry({ revokedAt: null, expiresAt: new Date(now + 7 * dayMs + 1).toISOString() }, now)).toBe(8);
    expect(isPartnerGrantExpiringSoon({ revokedAt: null, expiresAt: new Date(now + 7 * dayMs + 1).toISOString() }, now)).toBe(false);

    // 30 days remaining -> 30 days, NOT expiring soon.
    expect(daysUntilGrantExpiry({ revokedAt: null, expiresAt: new Date(now + 30 * dayMs).toISOString() }, now)).toBe(30);
    expect(isPartnerGrantExpiringSoon({ revokedAt: null, expiresAt: new Date(now + 30 * dayMs).toISOString() }, now)).toBe(false);
  });

  it('builds UTF-8 BOM audit CSV with RFC 4180 quoting and formula-injection neutralization (#12016)', () => {
    expect(escapePartnerAuditCsvCell('=CMD|"/C calc"!A0')).toBe('"\'=CMD|""/C calc""!A0"');
    expect(escapePartnerAuditCsvCell('+1+1')).toBe("'+1+1");
    expect(escapePartnerAuditCsvCell('-2+3')).toBe("'-2+3");
    expect(escapePartnerAuditCsvCell('@SUM(A1:A2)')).toBe("'@SUM(A1:A2)");
    expect(escapePartnerAuditCsvCell('\t=1+1')).toBe("'\t=1+1");
    expect(escapePartnerAuditCsvCell('\r=1+1')).toBe('"\'\r=1+1"');
    expect(escapePartnerAuditCsvCell('   =HYPERLINK("https://evil.test")')).toBe('"\'   =HYPERLINK(""https://evil.test"")"');
    expect(escapePartnerAuditCsvCell('\n+SUM(1,2)')).toBe('"\'\n+SUM(1,2)"');
    expect(escapePartnerAuditCsvCell('normal, "quoted"')).toBe('"normal, ""quoted"""');
    expect(escapePartnerAuditCsvCell(null)).toBe('');

    const rows: PartnerAuditListItem[] = [
      {
        id: '00000000-0000-4000-8000-000000000501',
        grantId: '00000000-0000-4000-8000-000000000101',
        clientId: '=evil-client',
        scopeUsed: 'finance:partner:read',
        httpMethod: 'GET',
        endpoint: '/partner/v1/ledger,summary',
        httpStatus: 200,
        requestRef: '+req-ref-"01"',
        createdAt: '2026-12-23T06:00:00Z',
      },
      {
        id: '00000000-0000-4000-8000-000000000502',
        grantId: '00000000-0000-4000-8000-000000000102',
        clientId: 'safe-client',
        scopeUsed: null,
        httpMethod: 'POST',
        endpoint: '/partner/v1/proposals',
        httpStatus: 403,
        requestRef: null,
        createdAt: '2026-12-23T06:05:00Z',
      },
    ];

    const csv = buildPartnerAuditCsv(rows);
    expect(csv.startsWith('\uFEFF')).toBe(true);
    const lines = csv.slice(1).split('\r\n');
    expect(lines).toHaveLength(3);
    expect(lines[0]).toBe(PARTNER_AUDIT_CSV_HEADERS.join(','));
    expect(lines[1]).toBe(
      '2026-12-23T06:00:00Z,00000000-0000-4000-8000-000000000101,\'=evil-client,GET,"/partner/v1/ledger,summary",200,finance:partner:read,"\'+req-ref-""01"""',
    );
    expect(lines[2]).toBe(
      '2026-12-23T06:05:00Z,00000000-0000-4000-8000-000000000102,safe-client,POST,/partner/v1/proposals,403,,',
    );

    const fixedDate = new Date('2026-12-23T08:00:00Z');
    expect(partnerAuditCsvFilename(undefined, fixedDate)).toBe('accounting-partner-audit-2026-12-23.csv');
    expect(partnerAuditCsvFilename('00000000-0000-4000-8000-000000000101', fixedDate)).toBe(
      'accounting-partner-audit-00000000-2026-12-23.csv',
    );
    expect(partnerAuditCsvFilename('../bad/path', fixedDate)).toBe('accounting-partner-audit-badpath-2026-12-23.csv');
  });

  it('fetches up to 200 filtered rows, downloads a UTF-8 BOM CSV blob, and signals when the 200-row cap is reached (#12016)', async () => {
    const makeRow = (index: number): PartnerAuditListItem => ({
      id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
      grantId: '00000000-0000-4000-8000-000000000101',
      clientId: index === 0 ? '=formula-client' : `client-${index}`,
      scopeUsed: 'finance:partner:read',
      httpMethod: 'GET',
      endpoint: `/partner/v1/ledger/${index}`,
      httpStatus: 200,
      requestRef: `req-${index}`,
      createdAt: '2026-12-23T06:00:00Z',
    });

    // Capture the Blob and anchor interactions in downloadPartnerAuditCsv.
    const capturedBlobs: Blob[] = [];
    let clicked = false;
    let removed = false;
    const fakeAnchor = {
      href: '',
      download: '',
      style: { display: '' },
      click: () => {
        clicked = true;
      },
      remove: () => {
        removed = true;
      },
    };
    const origDocument = globalThis.document;
    const origCreateObjectUrl = URL.createObjectURL;
    const origRevokeObjectUrl = URL.revokeObjectURL;
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    try {
      const revokedUrls: string[] = [];
      URL.createObjectURL = (blob: Blob | MediaSource) => {
        capturedBlobs.push(blob as Blob);
        return 'blob:partner-audit-test';
      };
      URL.revokeObjectURL = (url: string) => {
        revokedUrls.push(url);
      };
      Object.defineProperty(globalThis, 'document', {
        configurable: true,
        value: {
          createElement: () => fakeAnchor,
          body: {
            append: () => undefined,
          },
        },
      });

      const requestedInputs: Array<{ grantId?: string; limit: number }> = [];
      const seventyFiveRows = Array.from({ length: 75 }, (_, i) => makeRow(i));
      const partialResult = await exportPartnerAuditCsvRows({
        grantId: '00000000-0000-4000-8000-000000000101',
        fetchAudit: async (input) => {
          requestedInputs.push(input);
          return seventyFiveRows;
        },
        download: downloadPartnerAuditCsv,
        now: new Date('2026-12-23T08:00:00Z'),
      });

      expect(requestedInputs).toEqual([
        { grantId: '00000000-0000-4000-8000-000000000101', limit: PARTNER_AUDIT_EXPORT_LIMIT },
      ]);
      expect(partialResult).toEqual({
        grantId: '00000000-0000-4000-8000-000000000101',
        exportedCount: 75,
        truncatedAtLimit: false,
        filename: 'accounting-partner-audit-00000000-2026-12-23.csv',
      });
      expect(clicked).toBe(true);
      expect(removed).toBe(true);
      expect(fakeAnchor.download).toBe('accounting-partner-audit-00000000-2026-12-23.csv');
      expect(capturedBlobs).toHaveLength(1);
      expect(capturedBlobs[0]!.type).toBe('text/csv;charset=utf-8');
      const blobBytes = new Uint8Array(await capturedBlobs[0]!.arrayBuffer());
      expect(Array.from(blobBytes.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
      const blobText = await capturedBlobs[0]!.text();
      const blobLines = blobText.split('\r\n');
      expect(blobLines).toHaveLength(76);
      expect(blobLines[0]).toBe(PARTNER_AUDIT_CSV_HEADERS.join(','));
      expect(blobLines[1]).toContain("'=formula-client");

      vi.advanceTimersByTime(1000);
      expect(revokedUrls).toEqual(['blob:partner-audit-test']);

      // When 200 rows come back, truncatedAtLimit is true so the UI displays the cap notice.
      const cappedRows = Array.from({ length: PARTNER_AUDIT_EXPORT_LIMIT }, (_, i) => makeRow(i));
      const cappedResult = await exportPartnerAuditCsvRows({
        grantId: '',
        fetchAudit: async (input) => {
          requestedInputs.push(input);
          return cappedRows;
        },
        download: () => undefined,
        now: new Date('2026-12-23T08:00:00Z'),
      });
      expect(requestedInputs[1]).toEqual({ limit: PARTNER_AUDIT_EXPORT_LIMIT });
      expect(cappedResult.grantId).toBe('');
      expect(cappedResult.exportedCount).toBe(PARTNER_AUDIT_EXPORT_LIMIT);
      expect(cappedResult.truncatedAtLimit).toBe(true);
      expect(cappedResult.filename).toBe('accounting-partner-audit-2026-12-23.csv');

      // Exporting twice within the global 30s staleTime window must bypass the cache (staleTime: 0).
      const staleAwareClient = new QueryClient({
        defaultOptions: { queries: { staleTime: 30_000 } },
      });
      auditFetchHolder.calls = [];
      auditFetchHolder.rows = [makeRow(0)];
      const firstRows = await fetchPartnerAuditForExport(staleAwareClient, {
        grantId: '00000000-0000-4000-8000-000000000101',
        limit: PARTNER_AUDIT_EXPORT_LIMIT,
      });
      auditFetchHolder.rows = [makeRow(0), makeRow(1)];
      const secondRows = await fetchPartnerAuditForExport(staleAwareClient, {
        grantId: '00000000-0000-4000-8000-000000000101',
        limit: PARTNER_AUDIT_EXPORT_LIMIT,
      });
      expect(auditFetchHolder.calls).toEqual([
        { grantId: '00000000-0000-4000-8000-000000000101', limit: PARTNER_AUDIT_EXPORT_LIMIT },
        { grantId: '00000000-0000-4000-8000-000000000101', limit: PARTNER_AUDIT_EXPORT_LIMIT },
      ]);
      expect(firstRows).toHaveLength(1);
      expect(secondRows).toHaveLength(2);
    } finally {
      vi.useRealTimers();
      URL.createObjectURL = origCreateObjectUrl;
      URL.revokeObjectURL = origRevokeObjectUrl;
      if (origDocument === undefined) {
        delete (globalThis as { document?: Document }).document;
      } else {
        Object.defineProperty(globalThis, 'document', {
          configurable: true,
          value: origDocument,
        });
      }
    }
  });

  it('renders 7-day expiring grant banner, warning badge, and renewal link only for active grants expiring within 7 days (#12016)', () => {
    const now = Date.parse('2026-12-23T00:00:00Z');
    const dayMs = 86_400_000;
    const directory: AccountingPartnerDirectory = {
      version: 1,
      partners: [
        {
          id: 'example-cpa',
          name: 'Example Accounting Partner',
          tagline: 'Monthly bookkeeping and review',
          description: 'Connect your books over OAuth 2.1.',
          logoUrl: 'https://cdn.example.com/logo.svg',
          websiteUrl: 'https://partner.example.com',
          privacyUrl: 'https://partner.example.com/privacy',
          supportUrl: 'https://partner.example.com/support',
          oauthClientId: 'https://partner.example.com/oauth/client-metadata.json',
          authorizeInitiateUrl: 'https://partner.example.com/connect/ludy',
          localizationPacks: ['vn'],
          countryCodes: ['VN'],
          recommendedScopes: ['finance:partner:read'],
          defaultDuration: '30d',
          recommended: true,
        },
      ],
    };

    const expiringGrant: PartnerGrantListItem = {
      id: '00000000-0000-4000-8000-000000000201',
      consentedBy: MEMBERS[0]!.userId,
      clientId: 'https://partner.example.com/oauth/client-metadata.json',
      clientName: 'Example Accounting Partner',
      directoryPartnerId: 'example-cpa',
      scopes: ['finance:partner:read'],
      createdAt: '2026-11-26T00:00:00Z',
      expiresAt: new Date(now + 3 * dayMs).toISOString(),
      lastUsedAt: null,
      revokedAt: null,
      revokedBy: null,
    };

    const continuousGrant: PartnerGrantListItem = {
      id: '00000000-0000-4000-8000-000000000202',
      consentedBy: MEMBERS[0]!.userId,
      clientId: 'continuous-client',
      clientName: 'Continuous Partner',
      directoryPartnerId: null,
      scopes: ['finance:partner:read'],
      createdAt: '2026-11-01T00:00:00Z',
      expiresAt: null,
      lastUsedAt: null,
      revokedAt: null,
      revokedBy: null,
    };

    const enHtml = renderCard({
      canManage: true,
      directory,
      grants: [expiringGrant, continuousGrant],
      nowMs: now,
      locale: 'en',
    });
    expect(enHtml).toContain('data-testid="accounting-partner-expiring-banner"');
    expect(enHtml).toContain('1 accounting partner connection expires within 7 days');
    expect(enHtml).toContain('data-testid="accounting-partner-expiring-badge"');
    expect(enHtml).toContain('Expiring in 3 days');
    expect(enHtml).toContain('data-testid="accounting-partner-reauthorize-link"');
    expect(enHtml).toContain('href="https://partner.example.com/connect/ludy"');
    expect(enHtml).toContain('aria-label="Re-authorize Example Accounting Partner"');
    expect(enHtml).toContain('max-md:min-h-11');

    const viHtml = renderCard({
      canManage: true,
      directory,
      grants: [expiringGrant],
      nowMs: now,
      locale: 'vi',
    });
    expect(viHtml).toContain('Sắp hết hạn trong 3 ngày');
    expect(viHtml).toContain('Cấp quyền lại cho Example Accounting Partner');

    // When OAuth is disabled, do not expose authorizeInitiateUrl in renewal link.
    configHolder.mcpEnabled = false;
    try {
      const disabledOauthHtml = renderCard({
        canManage: true,
        directory,
        grants: [expiringGrant],
        nowMs: now,
        locale: 'en',
      });
      expect(disabledOauthHtml).toContain('data-testid="accounting-partner-expiring-badge"');
      expect(disabledOauthHtml).toContain('data-testid="accounting-partner-reauthorize-directory-link"');
      expect(disabledOauthHtml).toContain('href="#accounting-partner-directory-heading"');
      expect(disabledOauthHtml).not.toContain('data-testid="accounting-partner-reauthorize-link"');
      expect(disabledOauthHtml).not.toContain('https://partner.example.com/connect/ludy');
    } finally {
      configHolder.mcpEnabled = true;
    }

    // Continuous, >7d, expired, and revoked grants do not show expiring banner or badge.
    const nonExpiringHtml = renderCard({
      canManage: true,
      directory: { version: 1, partners: [] },
      grants: [
        continuousGrant,
        {
          ...expiringGrant,
          id: '00000000-0000-4000-8000-000000000203',
          expiresAt: new Date(now + 10 * dayMs).toISOString(),
        },
        {
          ...expiringGrant,
          id: '00000000-0000-4000-8000-000000000204',
          expiresAt: new Date(now - dayMs).toISOString(),
        },
        {
          ...expiringGrant,
          id: '00000000-0000-4000-8000-000000000205',
          revokedAt: new Date(now - 3_600_000).toISOString(),
          revokedBy: MEMBERS[0]!.userId,
        },
      ],
      nowMs: now,
      locale: 'en',
    });
    expect(nonExpiringHtml).not.toContain('data-testid="accounting-partner-expiring-banner"');
    expect(nonExpiringHtml).not.toContain('data-testid="accounting-partner-expiring-badge"');
    expect(nonExpiringHtml).not.toContain('data-testid="accounting-partner-expiring-renewal"');
  });

  it('renders accessible Export CSV button in Partner Access Audit disclosure with vi/en parity (#12016)', () => {
    const auditRows: PartnerAuditListItem[] = [
      {
        id: '00000000-0000-4000-8000-000000000601',
        grantId: '00000000-0000-4000-8000-000000000101',
        clientId: 'partner-client',
        scopeUsed: 'finance:partner:read',
        httpMethod: 'GET',
        endpoint: '/partner/v1/ledger',
        httpStatus: 200,
        requestRef: 'req-123',
        createdAt: '2026-12-23T06:00:00Z',
      },
    ];

    const populatedHtml = renderCard({
      canManage: true,
      directory: { version: 1, partners: [] },
      grants: [],
      audit: auditRows,
      defaultAuditOpen: true,
      locale: 'en',
    });
    const populatedExportButton =
      populatedHtml.match(/<button[^>]*data-testid="accounting-partner-audit-export-csv"[^>]*>/)?.[0] ?? '';
    expect(populatedExportButton).not.toBe('');
    expect(populatedExportButton).toContain('aria-label="Export CSV of partner access audit log"');
    expect(populatedExportButton).toContain('max-md:min-h-11');
    expect(populatedExportButton).not.toContain('disabled=""');
    expect(populatedHtml).toContain('Export CSV');

    const emptyHtml = renderCard({
      canManage: true,
      directory: { version: 1, partners: [] },
      grants: [],
      audit: [],
      defaultAuditOpen: true,
      locale: 'vi',
    });
    const emptyExportButton =
      emptyHtml.match(/<button[^>]*data-testid="accounting-partner-audit-export-csv"[^>]*>/)?.[0] ?? '';
    expect(emptyExportButton).not.toBe('');
    expect(emptyExportButton).toContain('disabled=""');
    expect(emptyHtml).toContain('Xuất CSV');
    expect(emptyHtml).not.toContain('Hỏi Ly');
    expect(emptyHtml.toLowerCase()).not.toContain('an nhan');

    // Bilingual vi/en key parity for accountingPartnerSettings.
    expect(Object.keys(viMessages.accountingPartnerSettings).sort()).toEqual(
      Object.keys(en.accountingPartnerSettings).sort(),
    );
  });
});
