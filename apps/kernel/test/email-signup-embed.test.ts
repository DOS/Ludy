// SPDX-License-Identifier: AGPL-3.0-only
// Unit & security tests for embeddable signup form CSP headers, origin/redirect validators, and HTML rendering (#8946).
import { describe, expect, it } from 'vitest';
import {
  normalizeEmailEmbedOrigin,
  normalizeEmailSignupRedirectUrl,
} from '@ludy/kernel-contract';
import {
  computeSignupFormVersion,
  emailSignupPageCsp,
  generateSignupScriptNonce,
  renderSignupConfirmResultPage,
  renderSignupFormPage,
  validatedEmbedOrigins,
  type EmailSignupFormPublicView,
} from '../src/email-signup.ts';

const baseForm: EmailSignupFormPublicView = {
  slug: 'ban-tin-thang',
  title: 'Đăng ký nhận bản tin',
  description: 'Cập nhật sản phẩm mới mỗi tháng',
  topicId: '00000000-0000-7000-8000-000000000001',
  topicName: 'Bản tin tháng',
  preferenceText: 'Nhận bản tin hằng tháng',
  consentText: 'Tôi đồng ý nhận email tiếp thị theo Nghị định 91.',
  consentTextVersion: 'v1',
  doubleOptIn: true,
  orgName: 'Cửa hàng Minh',
  embedEnabled: true,
  embedAllowedOrigins: ['https://shop.vn', 'https://www.shop.vn'],
  buttonLabel: 'Tham gia ngay',
  accentPreset: 'emerald',
  collectPhone: true,
  collectCompany: true,
  redirectUrl: 'https://shop.vn/cam-on?src=ludy',
};

describe('email signup embed validators & CSP (#8946)', () => {
  it('accepts strict HTTPS origins and rejects wildcards, non-HTTPS, paths, queries, userinfo, and bad ports', () => {
    expect(normalizeEmailEmbedOrigin('https://Shop.VN')).toBe('https://shop.vn');
    expect(normalizeEmailEmbedOrigin('https://sub.my-shop.vn:8443')).toBe('https://sub.my-shop.vn:8443');

    const badOrigins = [
      '*',
      'https://*.shop.vn',
      'https:',
      'http://shop.vn',
      'javascript:alert(1)',
      'data:text/html,<h1>x</h1>',
      'https://shop.vn/path',
      'https://shop.vn?a=1',
      'https://shop.vn#frag',
      'https://user@example.com',
      'https://user:pass@shop.vn',
      'https://shop.vn:0',
      'https://shop.vn:70000',
      'https://shop.vn\nX-Injected: 1',
      'https://shop..vn',
    ];
    for (const raw of badOrigins) {
      expect(normalizeEmailEmbedOrigin(raw), raw).toBeNull();
    }
  });

  it('accepts strict HTTPS redirect URLs and rejects javascript:, data:, http:, userinfo, and oversized URLs', () => {
    expect(normalizeEmailSignupRedirectUrl('https://shop.vn/cam-on?ok=1')).toBe('https://shop.vn/cam-on?ok=1');
    expect(normalizeEmailSignupRedirectUrl('http://shop.vn/cam-on')).toBeNull();
    expect(normalizeEmailSignupRedirectUrl('javascript:alert(1)')).toBeNull();
    expect(normalizeEmailSignupRedirectUrl('data:text/html,<script>alert(1)</script>')).toBeNull();
    expect(normalizeEmailSignupRedirectUrl('https://user:pass@shop.vn/cam-on')).toBeNull();
    expect(normalizeEmailSignupRedirectUrl(`https://shop.vn/${'a'.repeat(500)}`)).toBeNull();
  });

  it('keeps frame-ancestors none by default and emits exact validated HTTPS origins in embed mode', () => {
    const defaultCsp = emailSignupPageCsp(false);
    expect(defaultCsp).toContain("frame-ancestors 'none'");
    expect(defaultCsp).not.toContain('unsafe-inline\' ; script-src');
    expect(defaultCsp).not.toContain('script-src');

    const nonce = generateSignupScriptNonce();
    const embedCsp = emailSignupPageCsp(true, {
      embedOrigins: ['https://shop.vn', 'https://*.evil.vn', 'http://evil.vn', 'https://www.shop.vn'],
      scriptNonce: nonce,
    });
    expect(embedCsp).toContain('frame-ancestors https://shop.vn https://www.shop.vn');
    expect(embedCsp).not.toContain('evil.vn');
    expect(embedCsp).toContain(`script-src 'nonce-${nonce}' https://challenges.cloudflare.com`);
    expect(embedCsp).toContain('frame-src https://challenges.cloudflare.com');

    // All invalid origins fall back safely to frame-ancestors 'none'.
    const fallbackCsp = emailSignupPageCsp(false, { embedOrigins: ['*', 'http://evil.vn'] });
    expect(fallbackCsp).toContain("frame-ancestors 'none'");
    expect(validatedEmbedOrigins(['https://a.vn', 'https://A.VN', 'http://b.vn'])).toEqual(['https://a.vn']);
  });

  it('renders chromeless embed form with customization, optional fields, Decree 91 consent, formVersion, and zero-PII resize postMessage', () => {
    const nonce = generateSignupScriptNonce();
    const html = renderSignupFormPage({
      form: baseForm,
      brand: 'Ludy',
      embed: true,
      scriptNonce: nonce,
    });
    expect(html).toContain('data-embed="1"');
    expect(html).toContain('action="/-/f/ban-tin-thang?embed=1"');
    expect(html).toContain(`name="formVersion" value="${computeSignupFormVersion(baseForm)}"`);
    expect(html).toContain('name="phone"');
    expect(html).toContain('name="company"');
    expect(html).toContain('Tham gia ngay');
    expect(html).toContain('#047857');
    expect(html).toContain(baseForm.consentText);
    expect(html).toContain(`nonce="${nonce}"`);
    expect(html).toContain('ludy-signup-resize');
  });

  it('renders safe top-level redirect only on confirmed single-opt-in submit or double-opt-in confirm, never on pending double-opt-in', () => {
    const nonce = generateSignupScriptNonce();
    const pendingHtml = renderSignupFormPage({
      form: baseForm,
      submitted: { status: 'pending_confirmation', doubleOptIn: true },
      embed: true,
      scriptNonce: nonce,
    });
    expect(pendingHtml).not.toContain('https://shop.vn/cam-on');

    const singleOptInHtml = renderSignupFormPage({
      form: { ...baseForm, doubleOptIn: false },
      submitted: { status: 'subscribed', doubleOptIn: false },
      embed: true,
      scriptNonce: nonce,
    });
    expect(singleOptInHtml).toContain('https://shop.vn/cam-on?src=ludy');
    expect(singleOptInHtml).toContain('window.top.location.assign');
    expect(singleOptInHtml).toContain('target="_top"');

    const confirmHtml = renderSignupConfirmResultPage({
      confirmed: true,
      orgName: 'Cửa hàng Minh',
      topicName: 'Bản tin tháng',
      redirectUrl: 'https://shop.vn/cam-on',
      scriptNonce: nonce,
    });
    expect(confirmHtml).toContain('https://shop.vn/cam-on');
    expect(confirmHtml).toContain(`nonce="${nonce}"`);

    // Unsafe redirect is silently dropped on render even if passed directly.
    const unsafeConfirmHtml = renderSignupConfirmResultPage({
      confirmed: true,
      orgName: 'Cửa hàng Minh',
      topicName: 'Bản tin tháng',
      redirectUrl: 'javascript:alert(1)',
      scriptNonce: nonce,
    });
    expect(unsafeConfirmHtml).not.toContain('javascript:');
  });
});
