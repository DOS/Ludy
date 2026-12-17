// SPDX-License-Identifier: AGPL-3.0-only
// Unit & security tests for BYO external enrichment connector service (#9548):
// - SSRF protection (blocks non-HTTPS, private/reserved IPs, userinfo, custom ports, redirects, DNS-blocked targets);
// - CredentialBroker AES-GCM sealing/opening with context binding, masked suffix previews, 503 when broker unset;
// - Zero plaintext API keys in command payloads, outputs, errors, or lookup results;
// - Strict Zod JSON response parsing across generic HTTPS JSON, Hunter, Apollo, and VN OpenAPI presets;
// - Outbound lookups stage candidates via crm.enrichment.external_proposal.stage and NEVER mutate parties directly.
import { randomBytes, randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  CredentialVault,
  EgressError,
  parseVaultKey,
  type EgressOptions,
  type EgressResponse,
  type GuardedRequest,
  type Runtime,
  type UserActor,
} from '@ludy/kernel-runtime';
import { ENRICHMENT_CONNECTOR_FORBIDDEN_HEADER_NAMES, zCrmEnrichmentConnectorUpsertInput } from '@ludy/kernel-contract';
import {
  CONNECTOR_MAX_BYTES,
  assertPublicConnectorUrl,
  createEnrichmentConnectorService,
  maskApiKeySuffix,
  parseConnectorJsonCandidates,
} from '../src/crm-enrichment-connector.ts';
import { noCredentialBroker } from '../src/credentials.ts';

const ORG_ID = '00000000-0000-4000-8000-000000000001';
const PARTY_ID = '00000000-0000-4000-8000-000000000010';
const CONNECTOR_ID = '00000000-0000-4000-8000-000000000020';
const USER: UserActor = { type: 'user', userId: '00000000-0000-4000-8000-000000000099', aal: 'aal1' };

function makeVault(): CredentialVault {
  return new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);
}

describe('crm-enrichment-connector security & SSRF (#9548)', () => {
  it('masks API keys without exposing short secrets in full', () => {
    expect(maskApiKeySuffix('abc')).toBe('••••');
    expect(maskApiKeySuffix('secret')).toBe('••••et');
    expect(maskApiKeySuffix('test-key-aaaa9988')).toBe('••••9988');
  });

  it('blocks non-HTTPS URLs, credentials, custom ports, private IPs, and forbidden headers before egress', async () => {
    const mockRequest = vi.fn();
    const service = createEnrichmentConnectorService({ request: mockRequest });
    const runtime = {
      query: vi.fn(),
      execute: vi.fn(),
    } as unknown as Runtime;

    const blockedUrls = [
      'http://api.hunter.io/v2/people/find',
      'ftp://api.example.com/enrich',
      'file:///etc/passwd',
      'https://user:pass@api.example.com/enrich',
      'https://api.example.com:8443/enrich',
      'https://localhost/enrich',
      'https://127.0.0.1/enrich',
      'https://10.0.0.1/enrich',
      'https://172.16.0.5/enrich',
      'https://192.168.1.50/enrich',
      'https://169.254.169.254/latest/meta-data',
      'https://[::1]/enrich',
      'https://metadata.internal/enrich',
      'https://service.local/enrich',
      'https://api.example.com/enrich?api_key=abc123456',
      'https://api.example.com/enrich?token=abc123456',
      'https://api.example.com/enrich?Authorization=Bearer%20secret123',
      'https://api.example.com/enrich?q=Bearer%20secret123',
    ];

    for (const url of blockedUrls) {
      expect(() => assertPublicConnectorUrl(url), url).toThrow();
      await expect(
        service.upsert(
          { runtime, broker: makeVault(), orgId: ORG_ID, actor: USER },
          {
            preset: 'generic_https_json',
            name: 'Blocked',
            endpointUrl: url,
            authMode: 'none',
            enabled: true,
          },
        ),
      ).rejects.toMatchObject({ code: 'ENRICHMENT_CONNECTOR_URL_INVALID', status: 422 });
    }
    expect(mockRequest).not.toHaveBeenCalled();

    for (const forbidden of ENRICHMENT_CONNECTOR_FORBIDDEN_HEADER_NAMES) {
      expect(
        zCrmEnrichmentConnectorUpsertInput.safeParse({
          preset: 'generic_https_json',
          name: 'Bad Header',
          endpointUrl: 'https://api.example.com/enrich',
          authMode: 'header',
          authHeaderName: forbidden,
          apiKey: 'test-placeholder',
          enabled: true,
        }).success,
        forbidden,
      ).toBe(false);
    }
  });

  it('seals BYO API keys with CredentialBroker, blocks plaintext leakage, and returns 503 when broker is absent', async () => {
    const vault = makeVault();
    const secretKey = 'test-placeholder-token-00009988';
    const sealedCommandCalls: Array<{ name: string; input: Record<string, unknown> }> = [];
    const runtime = {
      query: vi.fn(),
      execute: vi.fn(async (name: string, input: Record<string, unknown>) => {
        sealedCommandCalls.push({ name, input });
        return {
          id: input.id,
          preset: input.preset,
          name: input.name,
          endpointUrl: input.endpointUrl,
          authMode: input.authMode,
          authHeaderName: input.authHeaderName ?? null,
          maskedKeySuffix: (input.sealedCredential as { maskedKeySuffix?: string } | undefined)?.maskedKeySuffix ?? null,
          hasSecret: input.authMode !== 'none',
          enabled: input.enabled,
          lastTestedAt: null,
          lastTestStatus: 'untested',
          lastErrorCode: null,
          createdAt: '2026-12-17T00:00:00.000Z',
          updatedAt: '2026-12-17T00:00:00.000Z',
        };
      }),
    } as unknown as Runtime;

    const service = createEnrichmentConnectorService({ request: vi.fn() });

    await expect(
      service.upsert(
        { runtime, broker: noCredentialBroker, orgId: ORG_ID, actor: USER },
        {
          preset: 'generic_https_json',
          name: 'Vendor A',
          endpointUrl: 'https://api.vendor-a.example/enrich',
          authMode: 'bearer',
          apiKey: secretKey,
          enabled: true,
        },
      ),
    ).rejects.toMatchObject({ code: 'BROKER_NOT_CONFIGURED', status: 503 });

    const saved = await service.upsert(
      { runtime, broker: vault, orgId: ORG_ID, actor: USER },
      {
        id: CONNECTOR_ID,
        preset: 'generic_https_json',
        name: 'Vendor A',
        endpointUrl: 'https://api.vendor-a.example/enrich',
        authMode: 'bearer',
        apiKey: secretKey,
        enabled: true,
      },
    );

    expect(saved.hasSecret).toBe(true);
    expect(saved.maskedKeySuffix).toBe('••••9988');
    expect(JSON.stringify(saved)).not.toContain(secretKey);
    expect(JSON.stringify(sealedCommandCalls)).not.toContain(secretKey);

    const sealedPayload = sealedCommandCalls[0]!.input.sealedCredential as { keyId: string; envelope: string };
    const opened = vault.open(
      { keyId: sealedPayload.keyId, envelope: Buffer.from(sealedPayload.envelope, 'base64') },
      { orgId: ORG_ID, provider: 'crm.enrichment_connector', externalAccountId: CONNECTOR_ID },
    );
    expect(opened).toBe(secretKey);
    expect(() =>
      vault.open(
        { keyId: sealedPayload.keyId, envelope: Buffer.from(sealedPayload.envelope, 'base64') },
        { orgId: ORG_ID, provider: 'crm.enrichment_connector', externalAccountId: randomUUID() },
      ),
    ).toThrow(/does not open/);

    // Keyless OpenAPI preset succeeds even when broker is unset.
    const keyless = await service.upsert(
      { runtime, broker: noCredentialBroker, orgId: ORG_ID, actor: USER },
      {
        preset: 'vn_registry_openapi',
        name: 'VN Registry OpenAPI',
        endpointUrl: 'https://api.example.vn/business/{taxCode}',
        authMode: 'none',
        enabled: true,
      },
    );
    expect(keyless.hasSecret).toBe(false);
    expect(keyless.maskedKeySuffix).toBeNull();
    expect(keyless.endpointUrl).toBe('https://api.example.vn/business/%7BtaxCode%7D');

    // Control characters inside API key are rejected before sealing.
    expect(
      zCrmEnrichmentConnectorUpsertInput.safeParse({
        preset: 'generic_https_json',
        name: 'Bad Key',
        endpointUrl: 'https://api.vendor-a.example/enrich',
        authMode: 'bearer',
        apiKey: 'bad-key\nline2',
        enabled: true,
      }).success,
    ).toBe(false);
    await expect(
      service.upsert(
        { runtime, broker: vault, orgId: ORG_ID, actor: USER },
        {
          preset: 'generic_https_json',
          name: 'Bad Key',
          endpointUrl: 'https://api.vendor-a.example/enrich',
          authMode: 'bearer',
          apiKey: 'bad-key\r\nline2',
          enabled: true,
        },
      ),
    ).rejects.toMatchObject({ status: 422 });
  });

  it('enforces guardedRequest egress rules, error mapping, rate limits, and proposal staging on lookup', async () => {
    const vault = makeVault();
    const apiKey = 'hunter_live_secret_token_4321';
    const sealed = vault.seal(apiKey, {
      orgId: ORG_ID,
      provider: 'crm.enrichment_connector',
      externalAccountId: CONNECTOR_ID,
    });

    const baseSummary = {
      id: CONNECTOR_ID,
      preset: 'hunter' as const,
      name: 'Hunter B2B',
      endpointUrl: 'https://api.hunter.io/v2/people/find',
      authMode: 'header' as const,
      authHeaderName: 'X-API-KEY',
      maskedKeySuffix: '••••4321',
      hasSecret: true,
      enabled: true,
      lastTestedAt: null,
      lastTestStatus: 'untested' as const,
      lastErrorCode: null,
      createdAt: '2026-12-17T00:00:00.000Z',
      updatedAt: '2026-12-17T00:00:00.000Z',
    };

    const execCalls: Array<[string, Record<string, unknown>]> = [];
    const runtime = {
      query: vi.fn(async () => ({
        connector: baseSummary,
        sealedCredential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') },
        party: {
          id: PARTY_ID,
          kind: 'person' as const,
          name: 'Nguyen Van An',
          email: null,
          phone: null,
          website: 'https://acme.test',
          taxCode: null,
          companyName: 'Acme VN',
        },
      })),
      execute: vi.fn(async (name: string, input: Record<string, unknown>) => {
        execCalls.push([name, input]);
        if (name === 'crm.enrichment.connector.record_test') {
          return { connectorId: CONNECTOR_ID, status: input.status, testedAt: '2026-12-17T01:00:00.000Z' };
        }
        return {
          stagedCount: (input.candidates as unknown[]).length,
          deduplicatedCount: 0,
          items: [],
        };
      }),
    } as unknown as Runtime;

    const okRequest = vi.fn(async (url: string, req: GuardedRequest, opts: EgressOptions): Promise<EgressResponse> => {
      expect(url).toContain('https://api.hunter.io/v2/people/find');
      expect(url).toContain('domain=acme.test');
      expect(url).not.toContain(apiKey);
      expect(req.method).toBe('GET');
      expect(req.headers?.['X-API-KEY']).toBe(apiKey);
      expect(opts.httpsOnly).toBe(true);
      expect(opts.maxRedirects).toBe(0);
      expect(opts.maxBytes).toBeLessThanOrEqual(CONNECTOR_MAX_BYTES);
      expect(opts.timeoutMs).toBeLessThanOrEqual(8_000);
      expect(opts.overLimit).toBe('fail');
      return {
        url,
        status: 200,
        contentType: 'application/json',
        body: Buffer.from(
          JSON.stringify({
            data: {
              email: 'an.nguyen@example.com',
              position: 'Sales Director',
              phone_number: '0901234567',
              logo_url: 'javascript:alert(1)',
            },
          }),
          'utf8',
        ),
        truncated: false,
      };
    });

    const service = createEnrichmentConnectorService({ request: okRequest, perUserPerMinute: 2, perOrgPerMinute: 2 });
    const lookupRes = await service.lookup(
      { runtime, broker: vault, orgId: ORG_ID, actor: USER },
      { connectorId: CONNECTOR_ID, partyId: PARTY_ID, stageProposals: true },
    );
    expect(lookupRes.status).toBe('ok');
    expect(lookupRes.candidates).toEqual([
      { field: 'email', value: 'an.nguyen@example.com' },
      { field: 'phone', value: '0901234567' },
      { field: 'job_title', value: 'Sales Director' },
    ]);
    expect(lookupRes.stagedCount).toBe(3);
    expect(execCalls.map((c) => c[0])).toEqual(['crm.enrichment.external_proposal.stage']);
    expect(JSON.stringify(lookupRes)).not.toContain(apiKey);

    // Timeout test records 'timeout'.
    const timeoutService = createEnrichmentConnectorService({
      request: vi.fn(async () => {
        throw new EgressError('timeout', 'timed out');
      }),
    });
    const timeoutTest = await timeoutService.test({ runtime, broker: vault, orgId: ORG_ID, actor: USER }, CONNECTOR_ID);
    expect(timeoutTest.status).toBe('timeout');
    expect(timeoutTest.errorCode).toBe('TIMEOUT');

    // Redirect blocked + too_large checks.
    const redirectService = createEnrichmentConnectorService({
      request: vi.fn(async () => {
        throw new EgressError('redirects', 'redirect');
      }),
    });
    expect((await redirectService.test({ runtime, broker: vault, orgId: ORG_ID, actor: USER }, CONNECTOR_ID)).status).toBe('blocked');

    const tooLargeService = createEnrichmentConnectorService({
      request: vi.fn(async () => ({
        url: baseSummary.endpointUrl,
        status: 200,
        contentType: 'application/json',
        body: Buffer.alloc(CONNECTOR_MAX_BYTES + 1, 0x7b),
        truncated: false,
      })),
    });
    expect((await tooLargeService.test({ runtime, broker: vault, orgId: ORG_ID, actor: USER }, CONNECTOR_ID)).status).toBe(
      'invalid_response',
    );
  });

  it('parses generic JSON, Apollo, and Vietnam OpenAPI responses strictly and drops invalid fields', () => {
    const apollo = parseConnectorJsonCandidates(
      'apollo',
      {
        person: {
          name: 'Tran Binh\u0000',
          email: 'Binh.Tran@Example.COM',
          title: 'Head of Finance',
          phone_numbers: [{ sanitized_number: '+84 912 345 678' }],
        },
      },
      'person',
    );
    expect(apollo.valid).toBe(true);
    expect(apollo.candidates).toEqual(
      expect.arrayContaining([
        { field: 'email', value: 'binh.tran@example.com' },
        { field: 'phone', value: '+84 912 345 678' },
        { field: 'job_title', value: 'Head of Finance' },
      ]),
    );
    expect(apollo.candidates).toHaveLength(3);

    // Apollo organization lookups must isolate person data from organization records.
    const apolloOrg = parseConnectorJsonCandidates(
      'apollo',
      {
        person: {
          name: 'Tran Binh',
          email: 'personal@example.com',
          title: 'Director',
          phone_numbers: [{ sanitized_number: '0900000004' }],
          organization: {
            name: 'Cong ty Co phan Acme',
            domain: 'acme.vn',
            tax_code: '0301234567',
          },
        },
      },
      'organization',
    );
    expect(apolloOrg.valid).toBe(true);
    expect(apolloOrg.candidates).toEqual([
      { field: 'name', value: 'Cong ty Co phan Acme' },
      { field: 'tax_code', value: '0301234567' },
      { field: 'website', value: 'https://acme.vn' },
    ]);

    const vnRegistry = parseConnectorJsonCandidates(
      'vn_registry_openapi',
      {
        code: '00',
        data: {
          id: '0301234567',
          name: 'CONG TY TNHH ACME VIET NAM',
          address: '123 Nguyen Hue, Q1, TP HCM',
          website: 'http://acme.test',
        },
      },
      'organization',
    );
    expect(vnRegistry.valid).toBe(true);
    expect(vnRegistry.candidates).toEqual([
      { field: 'name', value: 'CONG TY TNHH ACME VIET NAM' },
      { field: 'address', value: '123 Nguyen Hue, Q1, TP HCM' },
      { field: 'website', value: 'http://acme.test' },
    ]);

    // Invalid shapes & upstream error payloads must fail schema validation instead of returning empty 'ok'.
    expect(parseConnectorJsonCandidates('generic_https_json', { candidates: 'invalid' }, 'person').valid).toBe(false);
    expect(parseConnectorJsonCandidates('generic_https_json', { email: 123 }, 'person').valid).toBe(false);
    expect(parseConnectorJsonCandidates('generic_https_json', { error: 'invalid credentials' }, 'person').valid).toBe(false);
    expect(parseConnectorJsonCandidates('generic_https_json', { message: 'Unauthorized' }, 'person').valid).toBe(false);
    expect(parseConnectorJsonCandidates('hunter', { data: null }, 'person')).toEqual({ valid: true, candidates: [] });
  });

  it('substitutes percent-encoded {taxCode} path templates in vn_registry_openapi test and lookup requests', async () => {
    const templateUrl = assertPublicConnectorUrl('https://api.example.vn/business/{taxCode}');
    expect(templateUrl).toBe('https://api.example.vn/business/%7BtaxCode%7D');

    const requestedUrls: string[] = [];
    const req = vi.fn(async (url: string): Promise<EgressResponse> => {
      requestedUrls.push(url);
      return {
        url,
        status: 200,
        contentType: 'application/json',
        body: Buffer.from(JSON.stringify({ data: { address: '123 Le Loi, Q1' } }), 'utf8'),
        truncated: false,
      };
    });

    let currentPartyTaxCode: string | null = '0301234567';
    const runtime = {
      query: vi.fn(async () => ({
        connector: {
          id: CONNECTOR_ID,
          preset: 'vn_registry_openapi' as const,
          name: 'VN OpenAPI',
          endpointUrl: templateUrl,
          authMode: 'none' as const,
          authHeaderName: null,
          maskedKeySuffix: null,
          hasSecret: false,
          enabled: true,
          lastTestedAt: null,
          lastTestStatus: 'untested' as const,
          lastErrorCode: null,
          createdAt: '2026-12-17T00:00:00.000Z',
          updatedAt: '2026-12-17T00:00:00.000Z',
        },
        sealedCredential: null,
        party: {
          id: PARTY_ID,
          kind: 'organization' as const,
          name: 'Acme VN',
          email: null,
          phone: null,
          website: null,
          taxCode: currentPartyTaxCode,
          companyName: null,
        },
      })),
      execute: vi.fn(async (name: string, input: Record<string, unknown>) => {
        if (name === 'crm.enrichment.connector.record_test') {
          return { connectorId: CONNECTOR_ID, status: input.status, testedAt: '2026-12-17T01:00:00.000Z' };
        }
        return { stagedCount: 1, deduplicatedCount: 0, items: [] };
      }),
    } as unknown as Runtime;

    const service = createEnrichmentConnectorService({ request: req });
    await service.test({ runtime, broker: makeVault(), orgId: ORG_ID, actor: USER }, CONNECTOR_ID);
    await service.lookup(
      { runtime, broker: makeVault(), orgId: ORG_ID, actor: USER },
      { connectorId: CONNECTOR_ID, partyId: PARTY_ID, stageProposals: true },
    );
    expect(requestedUrls).toEqual([
      'https://api.example.vn/business/0100000000',
      'https://api.example.vn/business/0301234567',
    ]);

    currentPartyTaxCode = null;
    await expect(
      service.lookup(
        { runtime, broker: makeVault(), orgId: ORG_ID, actor: USER },
        { connectorId: CONNECTOR_ID, partyId: PARTY_ID, stageProposals: true },
      ),
    ).rejects.toMatchObject({ status: 422 });
  });
});
