// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for eSign Wave 37A-2 External Template Catalog adapter (#11284):
//   - URL normalization & strict HTTPS/no-userinfo/no-query/port-443 validation
//   - CredentialBroker API key encryption round-trip, tenant+baseUrl binding, and masked hint
//   - SSRF rejection (HTTP, private/loopback/metadata IPs, path traversal itemId including . and ..)
//   - Deterministic Vietnamese PDF rendering with {{variable}} schema preservation & SIGN_MAX_PAGES cap
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  CredentialVault,
  DomainError,
  generateVaultKey,
  parseVaultKey,
} from '@ludy/kernel-runtime';
import {
  normalizeCatalogBaseUrl,
  renderExternalCatalogTemplatePdf,
} from '@ludy/mod-sign';
import { noCredentialBroker } from '../src/credentials.ts';
import {
  fetchExternalCatalogItem,
  fetchExternalCatalogList,
  openSignTemplateCatalogApiKey,
  sealSignTemplateCatalogApiKey,
} from '../src/sign-template-catalog.ts';

describe('eSign Wave 37A-2 External Template Catalog unit tests (#11284)', () => {
  it('normalizes valid HTTPS catalog base URLs and rejects insecure or malformed URLs', () => {
    expect(normalizeCatalogBaseUrl('https://luat.app/api/ludy-catalog///')).toBe(
      'https://luat.app/api/ludy-catalog',
    );
    expect(normalizeCatalogBaseUrl('https://catalog.example.test/')).toBe('https://catalog.example.test');

    expect(() => normalizeCatalogBaseUrl('http://luat.app/api')).toThrow(DomainError);
    expect(() => normalizeCatalogBaseUrl('https://user:pass@luat.app/api')).toThrow(DomainError);
    expect(() => normalizeCatalogBaseUrl('https://luat.app:8443/api')).toThrow(DomainError);
    expect(() => normalizeCatalogBaseUrl('https://luat.app/api?foo=bar')).toThrow(DomainError);
    expect(() => normalizeCatalogBaseUrl('https://luat.app/api#frag')).toThrow(DomainError);
    expect(() => normalizeCatalogBaseUrl('not-a-url')).toThrow(DomainError);
  });

  it('seals and opens optional bearer API keys bound to orgId and baseUrl and masks hints', () => {
    const broker = new CredentialVault([parseVaultKey(generateVaultKey())]);
    const orgA = randomUUID();
    const orgB = randomUUID();
    const urlA = 'https://luat.app/api/ludy-catalog';
    const urlB = 'https://other.example.test/api';
    const plaintext = 'test-catalog-key-aaaa1111';

    const sealed = sealSignTemplateCatalogApiKey(broker, orgA, urlA, plaintext);
    expect(sealed.keyId).toBeTruthy();
    expect(sealed.envelopeBase64).not.toContain(plaintext);
    expect(sealed.hint).toBe('cat_****1111');

    const opened = openSignTemplateCatalogApiKey(broker, orgA, urlA, {
      keyId: sealed.keyId,
      envelopeBase64: sealed.envelopeBase64,
    });
    expect(opened).toBe(plaintext);

    // Wrong org fails to open
    expect(() =>
      openSignTemplateCatalogApiKey(broker, orgB, urlA, {
        keyId: sealed.keyId,
        envelopeBase64: sealed.envelopeBase64,
      }),
    ).toThrow();

    // Different baseUrl fails to open (prevents cross-provider key replay)
    expect(() =>
      openSignTemplateCatalogApiKey(broker, orgA, urlB, {
        keyId: sealed.keyId,
        envelopeBase64: sealed.envelopeBase64,
      }),
    ).toThrow();

    expect(() => sealSignTemplateCatalogApiKey(noCredentialBroker, orgA, urlA, plaintext)).toThrow(DomainError);
  });

  it('blocks SSRF targets (HTTP, loopback, private IP, metadata IP) and path traversal itemIds', async () => {
    await expect(
      fetchExternalCatalogList({
        baseUrl: 'http://catalog.example.test/v1',
      }),
    ).rejects.toMatchObject({ code: 'SIGN_CATALOG_HTTPS_REQUIRED' });

    await expect(
      fetchExternalCatalogList({
        baseUrl: 'https://private.example.test/v1',
        egress: {
          resolve: async () => [{ address: '10.0.0.5', family: 4 }],
        },
      }),
    ).rejects.toMatchObject({ code: 'SIGN_CATALOG_SSRF_BLOCKED' });

    await expect(
      fetchExternalCatalogList({
        baseUrl: 'https://metadata.example.test/v1',
        egress: {
          resolve: async () => [{ address: '169.254.169.254', family: 4 }],
        },
      }),
    ).rejects.toMatchObject({ code: 'SIGN_CATALOG_SSRF_BLOCKED' });

    await expect(
      fetchExternalCatalogItem({
        baseUrl: 'https://loopback.example.test/v1',
        itemId: 'vn-nda-2026',
        egress: {
          resolve: async () => [{ address: '127.0.0.1', family: 4 }],
        },
      }),
    ).rejects.toMatchObject({ code: 'SIGN_CATALOG_SSRF_BLOCKED' });

    for (const badId of ['../secret', '.', '..']) {
      await expect(
        fetchExternalCatalogItem({
          baseUrl: 'https://luat.app/api/ludy-catalog',
          itemId: badId,
        }),
      ).rejects.toMatchObject({ code: 'SIGN_CATALOG_INVALID_ITEM_ID' });
    }
  });

  it('renders a valid Vietnamese PDF preserving {{variable}} keys and preplaced fields', () => {
    const rendered = renderExternalCatalogTemplatePdf({
      id: 'vn-service-2026',
      title: 'Hợp đồng cung cấp dịch vụ (Chuẩn B2B)',
      category: 'service',
      description: 'Mẫu hợp đồng dịch vụ tiêu chuẩn có biến điền nhanh.',
      bodyText:
        'Điều 1. Phạm vi công việc\nBên A: {{party_a_name}}\nBên B: {{party_b_name}}\nGiá trị: {{contract_value}} VNĐ\nHiệu lực từ: {{effective_date}}',
      variables: [
        { key: 'party_a_name', label: 'Tên Bên A', type: 'text', required: true },
        { key: 'party_b_name', label: 'Tên Bên B', type: 'text', required: true },
        { key: 'contract_value', label: 'Giá trị hợp đồng', type: 'money', required: true },
      ],
      defaultFields: [],
    });

    expect(Buffer.from(rendered.bytes.slice(0, 8)).toString('ascii')).toBe('%PDF-1.7');
    expect(rendered.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(rendered.pageCount).toBeGreaterThanOrEqual(1);
    expect(rendered.filename).toBe('vn-service-2026.pdf');
    expect(rendered.variableKeys).toEqual([
      'party_a_name',
      'party_b_name',
      'contract_value',
      'effective_date',
    ]);
    expect(rendered.preplacedFields).toHaveLength(4);
    expect(rendered.preplacedFields.map((f) => `${f.roleKey}:${f.fieldType}`)).toEqual([
      'r1:signature',
      'r1:date',
      'r2:signature',
      'r2:date',
    ]);
  });

  it('clamps custom defaultFields and rejects templates exceeding SIGN_MAX_PAGES', () => {
    const rendered = renderExternalCatalogTemplatePdf({
      id: 'vn-nda-custom',
      title: 'Thỏa thuận bảo mật (NDA)',
      bodyText: 'Các bên cam kết bảo mật thông tin {{project_name}}.',
      variables: [{ key: 'project_name', label: 'Tên dự án', type: 'text', required: true }],
      defaultFields: [
        {
          roleKey: 'r1',
          fieldType: 'signature',
          pageNumber: 99,
          xNorm: 0.1,
          yNorm: 0.8,
          wNorm: 0.3,
          hNorm: 0.08,
          label: 'Ký Bên A',
          required: true,
        },
      ],
    });

    expect(rendered.preplacedFields).toHaveLength(1);
    expect(rendered.preplacedFields[0]?.pageNumber).toBe(rendered.pageCount);
    expect(rendered.preplacedFields[0]?.label).toBe('Ký Bên A');

    expect(() =>
      renderExternalCatalogTemplatePdf({
        id: 'vn-too-long',
        title: 'Quá dài',
        bodyText: 'a\n'.repeat(12_000),
        variables: [],
        defaultFields: [],
      }),
    ).toThrow(DomainError);
  });
});
