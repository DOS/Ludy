// SPDX-License-Identifier: AGPL-3.0-only
// Product flow unit tests for BYO external enrichment connector service (#9548):
// (Security invariants for SSRF, query credentials, forbidden headers, sealing, and runtime clamps live in
//  apps/kernel/test/invariant/crm-enrichment-connector-egress.test.ts.)
// - Keyless Vietnam OpenAPI upsert & percent-encoded {taxCode} / ?taxCode={taxCode} substitution;
// - Lookup & test orchestration across presets (Hunter, Apollo, generic HTTPS JSON, Vietnam OpenAPI);
// - Strict JSON response extraction & upstream error envelope rejection;
// - Per-user rate-limiting behavior on repeated lookup calls.
import { randomBytes } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  CredentialVault,
  parseVaultKey,
  type EgressResponse,
  type GuardedRequest,
  type Runtime,
  type UserActor,
} from '@ludy/kernel-runtime';
import {
  assertPublicConnectorUrl,
  createEnrichmentConnectorService,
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

describe('crm-enrichment-connector service flows (#9548)', () => {
  it('supports keyless Vietnam OpenAPI upsert even without CredentialBroker and keeps template syntax', async () => {
    const runtime = {
      query: vi.fn(),
      execute: vi.fn(async (_name: string, input: Record<string, unknown>) => ({
        id: input.id,
        preset: input.preset,
        name: input.name,
        endpointUrl: input.endpointUrl,
        authMode: input.authMode,
        authHeaderName: null,
        maskedKeySuffix: null,
        hasSecret: false,
        enabled: input.enabled,
        lastTestedAt: null,
        lastTestStatus: 'untested',
        lastErrorCode: null,
        createdAt: '2026-12-17T00:00:00.000Z',
        updatedAt: '2026-12-17T00:00:00.000Z',
      })),
    } as unknown as Runtime;

    const service = createEnrichmentConnectorService({ request: vi.fn() });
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
  });

  it('runs Hunter lookups, deduplicates redundant fields, enforces rate limits, and stages candidates', async () => {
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
        return {
          stagedCount: (input.candidates as unknown[]).length,
          deduplicatedCount: 0,
          items: [],
        };
      }),
    } as unknown as Runtime;

    const okRequest = vi.fn(async (url: string, req: GuardedRequest): Promise<EgressResponse> => {
      expect(url).toContain('https://api.hunter.io/v2/people/find');
      expect(url).toContain('domain=acme.test');
      expect(req.method).toBe('GET');
      return {
        url,
        status: 200,
        contentType: 'application/json',
        body: Buffer.from(
          JSON.stringify({
            data: {
              full_name: 'Nguyen Van An',
              email: 'an.nguyen@example.com',
              position: 'Sales Director',
              phone_number: '0901234567',
            },
          }),
          'utf8',
        ),
        truncated: false,
      };
    });

    const service = createEnrichmentConnectorService({ request: okRequest, perUserPerMinute: 1, perOrgPerMinute: 10 });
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

    const limitedRes = await service.lookup(
      { runtime, broker: vault, orgId: ORG_ID, actor: USER },
      { connectorId: CONNECTOR_ID, partyId: PARTY_ID, stageProposals: true },
    );
    expect(limitedRes.status).toBe('rate_limited');
    expect(limitedRes.errorCode).toBe('RATE_LIMITED');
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
