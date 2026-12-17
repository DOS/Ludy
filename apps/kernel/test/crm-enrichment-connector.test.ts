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
    expect(parseConnectorJsonCandidates('hunter', { data: { name: 123 } }, 'person').valid).toBe(false);
    expect(parseConnectorJsonCandidates('generic_https_json', { error: 'invalid credentials' }, 'person').valid).toBe(false);
    expect(parseConnectorJsonCandidates('generic_https_json', { message: 'Unauthorized' }, 'person').valid).toBe(false);
    expect(parseConnectorJsonCandidates('hunter', { data: null }, 'person')).toEqual({ valid: true, candidates: [] });

    // Real Hunter /v2/people/find returns data.name as an object and nested employment/site/phoneNumbers.
    const hunterNested = parseConnectorJsonCandidates(
      'hunter',
      {
        data: {
          id: 'b3ae14fb-6725-56d1-ac68-a76f8ce04dec',
          name: {
            fullName: 'Matthew Tharp',
            givenName: 'Matthew',
            familyName: 'Tharp',
          },
          email: 'matt@hunter.example',
          location: 'Framingham, Massachusetts, United States',
          employment: {
            domain: 'hunter.example',
            name: 'Hunter',
            title: 'Chief Executive Officer',
          },
          site: {
            url: 'https://hunter.example',
            phoneNumbers: ['+1 555-0199'],
          },
          phoneNumbers: ['+1 555-0100'],
        },
        meta: { params: { email: 'matt@hunter.example' } },
      },
      'person',
    );
    expect(hunterNested.valid).toBe(true);
    expect(hunterNested.candidates).toEqual([
      { field: 'name', value: 'Matthew Tharp' },
      { field: 'email', value: 'matt@hunter.example' },
      { field: 'phone', value: '+1 555-0100' },
      { field: 'job_title', value: 'Chief Executive Officer' },
      { field: 'address', value: 'Framingham, Massachusetts, United States' },
    ]);

    // Hunter email-finder / partial given+family name fallback without exposing company site switchboard on a person.
    const hunterSplitName = parseConnectorJsonCandidates(
      'hunter',
      {
        data: {
          name: { givenName: 'Lan', familyName: 'Pham' },
          email: 'lan@acme.test',
          site: { url: 'https://acme.test', phoneNumbers: ['+84 28 3800 0000'] },
          phoneNumbers: [],
        },
      },
      'person',
    );
    expect(hunterSplitName.valid).toBe(true);
    expect(hunterSplitName.candidates).toEqual([
      { field: 'name', value: 'Lan Pham' },
      { field: 'email', value: 'lan@acme.test' },
    ]);

    const hunterFirstLast = parseConnectorJsonCandidates(
      'hunter',
      {
        data: {
          first_name: 'Minh',
          last_name: 'Le',
          email: 'minh@acme.test',
          position: 'Head of Ops',
        },
      },
      'person',
    );
    expect(hunterFirstLast.valid).toBe(true);
    expect(hunterFirstLast.candidates).toEqual([
      { field: 'name', value: 'Minh Le' },
      { field: 'email', value: 'minh@acme.test' },
      { field: 'job_title', value: 'Head of Ops' },
    ]);
  });

  it('routes Apollo lookups between POST /people/match and GET /organizations/enrich by party.kind', async () => {
    const vault = makeVault();
    const apiKey = 'test-apollo-placeholder';
    const sealed = vault.seal(apiKey, {
      orgId: ORG_ID,
      provider: 'crm.enrichment_connector',
      externalAccountId: CONNECTOR_ID,
    });

    let currentEndpointUrl = 'https://api.apollo.io/api/v1/people/match';
    let currentParty: {
      id: string;
      kind: 'person' | 'organization';
      name: string;
      email: string | null;
      phone: string | null;
      website: string | null;
      taxCode: string | null;
      companyName: string | null;
    } = {
      id: PARTY_ID,
      kind: 'organization',
      name: 'Cong ty Co phan Acme',
      email: null,
      phone: null,
      website: 'https://www.acme.test/about',
      taxCode: '0301234567',
      companyName: null,
    };

    const requests: Array<{ url: string; method: string; body?: string | undefined; contentType?: string | undefined }> = [];
    const req = vi.fn(async (url: string, init: GuardedRequest): Promise<EgressResponse> => {
      requests.push({
        url,
        method: init.method ?? 'GET',
        body: init.body ? Buffer.from(init.body).toString('utf8') : undefined,
        contentType: init.headers?.['content-type'],
      });
      if (url.includes('/organizations/enrich')) {
        return {
          url,
          status: 200,
          contentType: 'application/json',
          body: Buffer.from(
            JSON.stringify({
              success: true,
              organization: {
                name: 'Cong ty Co phan Acme',
                primary_domain: 'acme.test',
                primary_phone: { number: '+84 28 3800 1234', sanitized_number: '+842838001234' },
                raw_address: '123 Nguyen Hue, Q1',
                seo_description: 'B2B supplier in Vietnam',
                logo_url: 'https://cdn.example.com/acme.png',
              },
            }),
            'utf8',
          ),
          truncated: false,
        };
      }
      return {
        url,
        status: 200,
        contentType: 'application/json',
        body: Buffer.from(
          JSON.stringify({
            person: {
              name: 'Nguyen Van An',
              email: 'an@acme.test',
              title: 'CEO',
              phone_numbers: [{ sanitized_number: '+84901234567' }],
            },
          }),
          'utf8',
        ),
        truncated: false,
      };
    });

    const runtime = {
      query: vi.fn(async () => ({
        connector: {
          id: CONNECTOR_ID,
          preset: 'apollo' as const,
          name: 'Apollo B2B',
          endpointUrl: currentEndpointUrl,
          authMode: 'header' as const,
          authHeaderName: 'X-Api-Key',
          maskedKeySuffix: '••••lder',
          hasSecret: true,
          enabled: true,
          lastTestedAt: null,
          lastTestStatus: 'untested' as const,
          lastErrorCode: null,
          createdAt: '2026-12-17T00:00:00.000Z',
          updatedAt: '2026-12-17T00:00:00.000Z',
        },
        sealedCredential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') },
        party: currentParty,
      })),
      execute: vi.fn(async (_name: string, input: Record<string, unknown>) => ({
        stagedCount: (input.candidates as unknown[]).length,
        deduplicatedCount: 0,
        items: [],
      })),
    } as unknown as Runtime;

    const service = createEnrichmentConnectorService({ request: req });

    const orgRes = await service.lookup(
      { runtime, broker: vault, orgId: ORG_ID, actor: USER },
      { connectorId: CONNECTOR_ID, partyId: PARTY_ID, stageProposals: true },
    );
    expect(orgRes.status).toBe('ok');
    expect(orgRes.candidates).toEqual([
      { field: 'phone', value: '+842838001234' },
      { field: 'address', value: '123 Nguyen Hue, Q1' },
      { field: 'website', value: 'https://acme.test' },
      { field: 'description', value: 'B2B supplier in Vietnam' },
      { field: 'logo_url', value: 'https://cdn.example.com/acme.png' },
    ]);
    expect(requests[0]).toEqual({
      url: 'https://api.apollo.io/api/v1/organizations/enrich?domain=acme.test',
      method: 'GET',
      body: undefined,
      contentType: undefined,
    });

    currentParty = {
      id: PARTY_ID,
      kind: 'person',
      name: 'Nguyen Van An',
      email: 'an@acme.test',
      phone: null,
      website: null,
      taxCode: null,
      companyName: 'Cong ty Co phan Acme',
    };
    const personRes = await service.lookup(
      { runtime, broker: vault, orgId: ORG_ID, actor: USER },
      { connectorId: CONNECTOR_ID, partyId: PARTY_ID, stageProposals: false },
    );
    expect(personRes.status).toBe('ok');
    expect(requests[1]?.url).toBe('https://api.apollo.io/api/v1/people/match');
    expect(requests[1]?.method).toBe('POST');
    expect(JSON.parse(requests[1]!.body!)).toEqual({
      email: 'an@acme.test',
      name: 'Nguyen Van An',
      organization_name: 'Cong ty Co phan Acme',
      domain: 'acme.test',
    });

    // If an organization lacks both website and email domain on standard Apollo endpoints, fail cleanly before egress.
    currentEndpointUrl = 'https://api.apollo.io/api/v1/organizations/enrich';
    currentParty = {
      id: PARTY_ID,
      kind: 'organization',
      name: 'Cong ty Chua Co Domain',
      email: null,
      phone: null,
      website: null,
      taxCode: null,
      companyName: null,
    };
    await expect(
      service.lookup(
        { runtime, broker: vault, orgId: ORG_ID, actor: USER },
        { connectorId: CONNECTOR_ID, partyId: PARTY_ID, stageProposals: true },
      ),
    ).rejects.toMatchObject({ status: 422, code: 'VALIDATION' });
    expect(requests).toHaveLength(2);
  });

  it('tests Hunter via /v2/account and branches lookups between /v2/companies/find and /v2/people/find', async () => {
    const vault = makeVault();
    const apiKey = 'test-hunter-placeholder';
    const sealed = vault.seal(apiKey, {
      orgId: ORG_ID,
      provider: 'crm.enrichment_connector',
      externalAccountId: CONNECTOR_ID,
    });

    let currentEndpointUrl = 'https://api.hunter.io/v2/people/find';
    let currentParty: {
      id: string;
      kind: 'person' | 'organization';
      name: string;
      email: string | null;
      phone: string | null;
      website: string | null;
      taxCode: string | null;
      companyName: string | null;
    } | null = null;

    const requestedUrls: string[] = [];
    const req = vi.fn(async (url: string): Promise<EgressResponse> => {
      requestedUrls.push(url);
      if (url.includes('/v2/account')) {
        return {
          url,
          status: 200,
          contentType: 'application/json',
          body: Buffer.from(
            JSON.stringify({
              data: {
                first_name: 'Owner',
                last_name: 'Admin',
                email: 'admin@acme.test',
                plan_name: 'Starter',
              },
            }),
            'utf8',
          ),
          truncated: false,
        };
      }
      if (url.includes('/v2/companies/find')) {
        return {
          url,
          status: 200,
          contentType: 'application/json',
          body: Buffer.from(
            JSON.stringify({
              data: {
                name: 'Cong ty Co phan Acme',
                domain: 'acme.test',
                description: 'Enterprise B2B supplier',
                logo: 'https://cdn.example.com/acme.png',
                location: '123 Nguyen Hue, Q1',
                site: { phoneNumbers: ['+84 28 3800 1234'] },
              },
            }),
            'utf8',
          ),
          truncated: false,
        };
      }
      return {
        url,
        status: 200,
        contentType: 'application/json',
        body: Buffer.from(
          JSON.stringify({
            data: {
              name: { fullName: 'Nguyen Van An' },
              email: 'an@acme.test',
              employment: { title: 'CEO' },
            },
          }),
          'utf8',
        ),
        truncated: false,
      };
    });

    const runtime = {
      query: vi.fn(async () => ({
        connector: {
          id: CONNECTOR_ID,
          preset: 'hunter' as const,
          name: 'Hunter B2B',
          endpointUrl: currentEndpointUrl,
          authMode: 'header' as const,
          authHeaderName: 'X-API-KEY',
          maskedKeySuffix: '••••lder',
          hasSecret: true,
          enabled: true,
          lastTestedAt: null,
          lastTestStatus: 'untested' as const,
          lastErrorCode: null,
          createdAt: '2026-12-17T00:00:00.000Z',
          updatedAt: '2026-12-17T00:00:00.000Z',
        },
        sealedCredential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') },
        party: currentParty,
      })),
      execute: vi.fn(async (name: string, input: Record<string, unknown>) => {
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

    const service = createEnrichmentConnectorService({ request: req });

    // Default /v2/people/find test hits /v2/account with zero synthetic domain/email params.
    const testRes = await service.test({ runtime, broker: vault, orgId: ORG_ID, actor: USER }, CONNECTOR_ID);
    expect(testRes.status).toBe('ok');
    expect(requestedUrls[0]).toBe('https://api.hunter.io/v2/account');

    // Organization lookup routes to /v2/companies/find?domain=... on the exact same origin.
    currentParty = {
      id: PARTY_ID,
      kind: 'organization',
      name: 'Cong ty Co phan Acme',
      email: null,
      phone: null,
      website: 'https://www.acme.test/about',
      taxCode: '0301234567',
      companyName: null,
    };
    const orgLookup = await service.lookup(
      { runtime, broker: vault, orgId: ORG_ID, actor: USER },
      { connectorId: CONNECTOR_ID, partyId: PARTY_ID, stageProposals: true },
    );
    expect(orgLookup.status).toBe('ok');
    expect(requestedUrls[1]).toBe('https://api.hunter.io/v2/companies/find?domain=acme.test');
    expect(orgLookup.candidates).toEqual([
      { field: 'phone', value: '+84 28 3800 1234' },
      { field: 'address', value: '123 Nguyen Hue, Q1' },
      { field: 'website', value: 'https://acme.test' },
      { field: 'description', value: 'Enterprise B2B supplier' },
      { field: 'logo_url', value: 'https://cdn.example.com/acme.png' },
    ]);

    // Person lookup starting from a /v2/companies/find connector switches to /v2/people/find.
    currentEndpointUrl = 'https://api.hunter.io/v2/companies/find';
    currentParty = {
      id: PARTY_ID,
      kind: 'person',
      name: 'Nguyen Van An',
      email: 'an@acme.test',
      phone: null,
      website: null,
      taxCode: null,
      companyName: 'Cong ty Co phan Acme',
    };
    const personLookup = await service.lookup(
      { runtime, broker: vault, orgId: ORG_ID, actor: USER },
      { connectorId: CONNECTOR_ID, partyId: PARTY_ID, stageProposals: false },
    );
    expect(personLookup.status).toBe('ok');
    expect(requestedUrls[2]).toBe(
      'https://api.hunter.io/v2/people/find?email=an%40acme.test&domain=acme.test&full_name=Nguyen+Van+An',
    );

    // Organization missing both website and email domain fails cleanly before egress.
    currentParty = {
      id: PARTY_ID,
      kind: 'organization',
      name: 'Cong ty Chua Co Domain',
      email: null,
      phone: null,
      website: null,
      taxCode: null,
      companyName: null,
    };
    await expect(
      service.lookup(
        { runtime, broker: vault, orgId: ORG_ID, actor: USER },
        { connectorId: CONNECTOR_ID, partyId: PARTY_ID, stageProposals: true },
      ),
    ).rejects.toMatchObject({ status: 422, code: 'VALIDATION' });
    expect(requestedUrls).toHaveLength(3);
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
