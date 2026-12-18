// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained security invariants for BYO enrichment connector egress, SSRF, URL credentials, and sealing (#9548):
// - Blocks non-HTTPS protocols, userinfo credentials, custom ports, private/reserved IPs/hosts, and credential query params;
// - Refuses forbidden HTTP auth headers and CRLF header injection inside API keys before sealing;
// - Enforces 503 BROKER_NOT_CONFIGURED when sealing is unavailable and context-binds CredentialBroker AES-GCM envelopes;
// - Clamps guardedRequest options (httpsOnly, maxRedirects=0, timeout<=8s, maxBytes<=512 KiB, overLimit=fail) and never mutates parties.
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
  CONNECTOR_TIMEOUT_MS,
  assertPublicConnectorUrl,
  createEnrichmentConnectorService,
  maskApiKeySuffix,
} from '../../src/crm-enrichment-connector.ts';
import { noCredentialBroker } from '../../src/credentials.ts';

const ORG_ID = '00000000-0000-4000-8000-000000000001';
const PARTY_ID = '00000000-0000-4000-8000-000000000010';
const CONNECTOR_ID = '00000000-0000-4000-8000-000000000020';
const USER: UserActor = { type: 'user', userId: '00000000-0000-4000-8000-000000000099', aal: 'aal1' };

function makeVault(): CredentialVault {
  return new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);
}

describe('CRM BYO enrichment connector egress & sealing security invariants (#9548)', () => {
  it('blocks non-HTTPS URLs, userinfo, custom ports, private/reserved hosts, embedded query credentials, and forbidden headers', async () => {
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
      'https://user@api.example.com/enrich',
      'https://api.example.com:8443/enrich',
      'https://localhost/enrich',
      'https://127.0.0.1/enrich',
      'https://0.0.0.0/enrich',
      'https://10.0.0.1/enrich',
      'https://100.64.0.1/enrich',
      'https://172.16.0.5/enrich',
      'https://192.168.1.50/enrich',
      'https://169.254.169.254/latest/meta-data',
      'https://[::1]/enrich',
      'https://[fd00::1]/enrich',
      'https://[fe80::1]/enrich',
      'https://metadata.internal/enrich',
      'https://service.local/enrich',
      'https://api.example.com/enrich?api_key=abc123456',
      'https://api.example.com/enrich?access_key=abc123456',
      'https://api.example.com/enrich?accessKey=abc123456',
      'https://api.example.com/enrich?appcode=abc123456',
      'https://api.example.com/enrich?app_code=abc123456',
      'https://api.example.com/enrich?ocp-apim-subscription-key=abc123456',
      'https://api.example.com/enrich?Ocp-Apim-Subscription-Key=abc123456',
      'https://api.example.com/enrich?x-api-key=abc123456',
      'https://api.example.com/enrich?apiKey=abc123456',
      'https://api.example.com/enrich?token=abc123456',
      'https://api.example.com/enrich?auth_token=abc123456',
      'https://api.example.com/enrich?client_secret=abc123456',
      'https://api.example.com/enrich?password=abc123456',
      'https://api.example.com/enrich?pwd=abc123456',
      'https://api.example.com/enrich?sig=abc123456',
      'https://api.example.com/enrich?Authorization=Bearer%20secret123',
      'https://api.example.com/enrich?q=Bearer%20secret123',
      'https://api.example.com/enrich?q=Basic%20dXNlcjpwYXNz',
      'https://{mst}.attacker.example/lookup',
      'https://{taxCode}.attacker.example/lookup',
      'https://%7Bmst%7D.attacker.example/lookup',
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

    // Legacy or tampered persisted connector URLs holding query credentials or private IPs are blocked before egress.
    const legacyBlockedRuntime = {
      query: vi.fn(async () => ({
        connector: {
          id: CONNECTOR_ID,
          preset: 'generic_https_json',
          name: 'Tampered',
          endpointUrl: 'https://api.example.com/enrich?ocp-apim-subscription-key=leaked',
          authMode: 'none',
          authHeaderName: null,
          maskedKeySuffix: null,
          hasSecret: false,
          enabled: true,
          lastTestedAt: null,
          lastTestStatus: 'untested',
          lastErrorCode: null,
          createdAt: '2026-12-17T00:00:00.000Z',
          updatedAt: '2026-12-17T00:00:00.000Z',
        },
        sealedCredential: null,
        party: null,
      })),
      execute: vi.fn(async (_name: string, input: Record<string, unknown>) => ({
        connectorId: CONNECTOR_ID,
        status: input.status,
        testedAt: '2026-12-17T01:00:00.000Z',
      })),
    } as unknown as Runtime;
    const tamperedResult = await service.test({ runtime: legacyBlockedRuntime, broker: makeVault(), orgId: ORG_ID, actor: USER }, CONNECTOR_ID);
    expect(tamperedResult.status).toBe('blocked');
    expect(tamperedResult.errorCode).toBe('SSRF_BLOCKED');
    expect(mockRequest).not.toHaveBeenCalled();

    // Non-secret business lookup query params remain permitted.
    expect(() => assertPublicConnectorUrl('https://api.example.vn/lookup?taxCode={taxCode}&format=json')).not.toThrow();

    // Forbidden HTTP headers are rejected in both lower and mixed case.
    for (const forbidden of [...ENRICHMENT_CONNECTOR_FORBIDDEN_HEADER_NAMES, 'Host', 'Cookie', 'Set-Cookie']) {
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

    // Forbidden header persisted in execution context is blocked cleanly without decrypting secrets or egress.
    const forbiddenVault = makeVault();
    const forbiddenOpenSpy = vi.spyOn(forbiddenVault, 'open');
    const forbiddenSealed = forbiddenVault.seal('token', {
      orgId: ORG_ID,
      provider: 'crm.enrichment_connector',
      externalAccountId: CONNECTOR_ID,
    });
    const forbiddenHeaderRuntime = {
      query: vi.fn(async () => ({
        connector: {
          id: CONNECTOR_ID,
          preset: 'generic_https_json',
          name: 'Forbidden Header',
          endpointUrl: 'https://api.example.com/enrich',
          authMode: 'header',
          authHeaderName: 'Host',
          maskedKeySuffix: '••••1234',
          hasSecret: true,
          enabled: true,
          lastTestedAt: null,
          lastTestStatus: 'untested',
          lastErrorCode: null,
          createdAt: '2026-12-17T00:00:00.000Z',
          updatedAt: '2026-12-17T00:00:00.000Z',
        },
        sealedCredential: {
          keyId: forbiddenSealed.keyId,
          envelope: forbiddenSealed.envelope.toString('base64'),
        },
        party: null,
      })),
      execute: vi.fn(async (_name: string, input: Record<string, unknown>) => ({
        connectorId: CONNECTOR_ID,
        status: input.status,
        testedAt: '2026-12-17T01:00:00.000Z',
      })),
    } as unknown as Runtime;
    const forbiddenHdrRes = await service.test(
      { runtime: forbiddenHeaderRuntime, broker: forbiddenVault, orgId: ORG_ID, actor: USER },
      CONNECTOR_ID,
    );
    expect(forbiddenHdrRes.status).toBe('blocked');
    expect(forbiddenOpenSpy).not.toHaveBeenCalled();
    expect(mockRequest).not.toHaveBeenCalled();

    // Legacy stored template URL placing {mst}/{taxCode} inside hostname must block before secret decryption or egress.
    const hostTemplateRuntime = {
      query: vi.fn(async () => ({
        connector: {
          id: CONNECTOR_ID,
          preset: 'vn_registry_openapi',
          name: 'Host Template Attack',
          endpointUrl: 'https://%7Bmst%7D.attacker.example/lookup',
          authMode: 'header',
          authHeaderName: 'X-API-KEY',
          maskedKeySuffix: '••••1234',
          hasSecret: true,
          enabled: true,
          lastTestedAt: null,
          lastTestStatus: 'untested',
          lastErrorCode: null,
          createdAt: '2026-12-17T00:00:00.000Z',
          updatedAt: '2026-12-17T00:00:00.000Z',
        },
        sealedCredential: {
          keyId: forbiddenSealed.keyId,
          envelope: forbiddenSealed.envelope.toString('base64'),
        },
        party: {
          id: PARTY_ID,
          kind: 'organization',
          name: 'Acme VN',
          email: null,
          phone: null,
          website: null,
          taxCode: '0301234567',
          companyName: null,
        },
      })),
      execute: vi.fn(async (_name: string, input: Record<string, unknown>) => ({
        connectorId: CONNECTOR_ID,
        status: input.status,
        testedAt: '2026-12-17T01:00:00.000Z',
      })),
    } as unknown as Runtime;
    const hostTemplateRes = await service.test(
      { runtime: hostTemplateRuntime, broker: forbiddenVault, orgId: ORG_ID, actor: USER },
      CONNECTOR_ID,
    );
    expect(hostTemplateRes.status).toBe('blocked');
    expect(hostTemplateRes.errorCode).toBe('SSRF_BLOCKED');
    expect(forbiddenOpenSpy).not.toHaveBeenCalled();
    expect(mockRequest).not.toHaveBeenCalled();
  });

  it('seals secrets via CredentialBroker, blocks plaintext/CRLF leakage, and fails closed without broker', async () => {
    expect(maskApiKeySuffix('abc')).toBe('••••');
    expect(maskApiKeySuffix('secret')).toBe('••••et');
    expect(maskApiKeySuffix('test-key-aaaa9988')).toBe('••••9988');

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

  it('clamps guardedRequest options, maps egress refusals cleanly, and never mutates parties during lookup', async () => {
    const vault = makeVault();
    const apiKey = 'hunter_live_secret_token_4321';
    const sealed = vault.seal(apiKey, {
      orgId: ORG_ID,
      provider: 'crm.enrichment_connector',
      externalAccountId: CONNECTOR_ID,
    });

    const execCalls: Array<[string, Record<string, unknown>]> = [];
    const runtime = {
      query: vi.fn(async () => ({
        connector: {
          id: CONNECTOR_ID,
          preset: 'hunter',
          name: 'Hunter B2B',
          endpointUrl: 'https://api.hunter.io/v2/people/find',
          authMode: 'header',
          authHeaderName: 'X-API-KEY',
          maskedKeySuffix: '••••4321',
          hasSecret: true,
          enabled: true,
          lastTestedAt: null,
          lastTestStatus: 'untested',
          lastErrorCode: null,
          createdAt: '2026-12-17T00:00:00.000Z',
          updatedAt: '2026-12-17T00:00:00.000Z',
        },
        sealedCredential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') },
        party: {
          id: PARTY_ID,
          kind: 'person',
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
        return { stagedCount: 1, deduplicatedCount: 0, items: [] };
      }),
    } as unknown as Runtime;

    const okRequest = vi.fn(async (url: string, req: GuardedRequest, opts: EgressOptions): Promise<EgressResponse> => {
      expect(url).not.toContain(apiKey);
      expect(req.headers?.['X-API-KEY']).toBe(apiKey);
      expect(opts.httpsOnly).toBe(true);
      expect(opts.maxRedirects).toBe(0);
      expect(opts.overLimit).toBe('fail');
      expect(opts.timeoutMs).toBeLessThanOrEqual(CONNECTOR_TIMEOUT_MS);
      expect(opts.maxBytes).toBeLessThanOrEqual(CONNECTOR_MAX_BYTES);
      return {
        url,
        status: 200,
        contentType: 'application/json',
        body: Buffer.from(JSON.stringify({ data: { email: 'an@example.com', logo_url: 'javascript:alert(1)' } }), 'utf8'),
        truncated: false,
      };
    });

    // Oversized options passed to createEnrichmentConnectorService must clamp strictly to hard security ceilings.
    const clampedService = createEnrichmentConnectorService({
      request: okRequest,
      timeoutMs: 120_000,
      maxBytes: 10 * 1024 * 1024,
    });
    const lookupRes = await clampedService.lookup(
      { runtime, broker: vault, orgId: ORG_ID, actor: USER },
      { connectorId: CONNECTOR_ID, partyId: PARTY_ID, stageProposals: true },
    );
    expect(lookupRes.candidates).toEqual([{ field: 'email', value: 'an@example.com' }]);
    expect(execCalls.map((c) => c[0])).toEqual(['crm.enrichment.external_proposal.stage']);
    expect(JSON.stringify(lookupRes)).not.toContain(apiKey);

    for (const [egressCode, expectedStatus, expectedErr] of [
      ['blocked', 'blocked', 'SSRF_BLOCKED'],
      ['redirects', 'blocked', 'REDIRECT_BLOCKED'],
      ['timeout', 'timeout', 'TIMEOUT'],
      ['too_large', 'invalid_response', 'RESPONSE_TOO_LARGE'],
    ] as const) {
      const failSvc = createEnrichmentConnectorService({
        request: vi.fn(async () => {
          throw new EgressError(egressCode, egressCode);
        }),
      });
      const res = await failSvc.test({ runtime, broker: vault, orgId: ORG_ID, actor: USER }, CONNECTOR_ID);
      expect(res.status).toBe(expectedStatus);
      expect(res.errorCode).toBe(expectedErr);
    }

    // Response body exceeding CONNECTOR_MAX_BYTES is rejected even if mocked transport skips too_large.
    const oversizeBodySvc = createEnrichmentConnectorService({
      request: vi.fn(async () => ({
        url: 'https://api.hunter.io/v2/people/find',
        status: 200,
        contentType: 'application/json',
        body: Buffer.alloc(CONNECTOR_MAX_BYTES + 1, 0x7b),
        truncated: false,
      })),
    });
    const oversizeRes = await oversizeBodySvc.test({ runtime, broker: vault, orgId: ORG_ID, actor: USER }, CONNECTOR_ID);
    expect(oversizeRes.status).toBe('invalid_response');
    expect(oversizeRes.errorCode).toBe('RESPONSE_TOO_LARGE');
  });
});
