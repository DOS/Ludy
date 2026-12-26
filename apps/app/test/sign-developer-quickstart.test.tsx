// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for SignDeveloperQuickstartCard snippet builders (#11870, eSign Wave 38A).
import { describe, expect, it } from 'vitest';
import { zSignApiV1FromTemplateInput } from '@ludy/kernel-contract';
import {
  buildSignDeveloperQuickstartSnippets,
  resolveSafeApiBaseUrl,
  resolveSafeEmbedBaseUrl,
  resolveSafeSlug,
} from '../src/components/sign-developer-quickstart.tsx';

describe('sign-developer-quickstart helpers', () => {
  it('sanitizes org slugs and falls back to your-org for invalid values', () => {
    expect(resolveSafeSlug('Minh-Anh')).toBe('minh-anh');
    expect(resolveSafeSlug('../evil')).toBe('your-org');
    expect(resolveSafeSlug('')).toBe('your-org');
    expect(resolveSafeSlug(null)).toBe('your-org');
  });

  it('uses http:// origin for cURL self-host but neutral https:// placeholder for embed', () => {
    expect(resolveSafeApiBaseUrl('http://localhost:8080/')).toBe('http://localhost:8080');
    expect(resolveSafeEmbedBaseUrl('http://localhost:8080/')).toBe('https://<your-ludy-host>');
    expect(resolveSafeEmbedBaseUrl('https://sign.example.vn/')).toBe('https://sign.example.vn');
  });

  it('builds self-contained browser embed, HMAC webhook, and schema-valid cURL snippets without secrets', () => {
    const snippets = buildSignDeveloperQuickstartSnippets({
      embedBaseUrl: 'http://localhost:8080',
      apiBaseUrl: 'http://localhost:8080',
      orgSlug: '../bad-slug',
    });

    // Browser snippet is self-contained (does not import Node-coupled root @ludy/sign) and enforces https placeholder.
    expect(snippets.embed).not.toContain("from '@ludy/sign'");
    expect(snippets.embed).toContain("const LUDY_ORIGIN = 'https://<your-ludy-host>';");
    expect(snippets.embed).toContain('org=your-org#<one-time-signing-token>');
    expect(snippets.embed).toContain('event.origin !== LUDY_ORIGIN');

    // Webhook snippet is self-contained with node:crypto timingSafeEqual and environment placeholder only.
    expect(snippets.webhook).not.toContain("from '@ludy/sign'");
    expect(snippets.webhook).toContain("from 'node:crypto'");
    expect(snippets.webhook).toContain('timingSafeEqual');
    expect(snippets.webhook).toContain('process.env.LUDY_SIGN_WEBHOOK_SECRET');

    // cURL snippet targets local http:// origin instead of leaking keys to another host, and its body matches zSignApiV1FromTemplateInput.
    expect(snippets.curl).toContain('http://localhost:8080/api/v1/sign/envelopes/from-template');
    expect(snippets.curl).not.toContain('https://app.ludy.vn');

    const jsonMatch = snippets.curl.match(/-d '(\{.*\})'/);
    expect(jsonMatch?.[1]).toBeTruthy();
    const parsedPayload = JSON.parse(
      (jsonMatch?.[1] ?? '{}')
        .replace('<template-uuid>', '00000000-0000-4000-8000-000000000001')
        .replace('<role-key>', 'signer_1')
        .replace('<signer-name>', 'Nguyen Van A')
        .replace('<signer-email>', 'signer@example.com'),
    );
    expect(zSignApiV1FromTemplateInput.safeParse(parsedPayload).success).toBe(true);

    // Zero real secrets in any snippet.
    for (const value of Object.values(snippets)) {
      expect(value).not.toMatch(/ludy_sk_/);
      expect(value).not.toMatch(/whsec_/);
    }
  });
});
