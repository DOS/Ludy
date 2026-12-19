// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for the one-time Ludy Welcome & Quick-Start onboarding email template (#10383).
import { describe, expect, it } from 'vitest';
import { MAIL_TEMPLATES } from '../src/mail-templates.ts';
import { ONBOARDING_WELCOME_MAIL_TEMPLATE, renderOnboardingWelcomeMail } from '../src/onboarding-welcome-mail.ts';

const base = {
  org: 'Công ty <An Khang>',
  displayName: 'Nguyễn Minh <A>',
  orgKind: 'team' as const,
  language: 'vi' as const,
  home: '/an-khang/overview',
  settings: '/an-khang/notifications',
};

const render = (payload: unknown, brand = 'Ludy') =>
  renderOnboardingWelcomeMail({
    messageId: 'm-welcome-1',
    subject: null,
    payload: payload as Record<string, unknown>,
    publicUrl: 'https://app.ludy.example/',
    brand,
    inboundAddress: null,
    execute: () => Promise.reject(new Error('welcome mail mints nothing')),
  });

describe('onboarding welcome mail template (#10383)', () => {
  it('is registered under its template key', () => {
    expect(MAIL_TEMPLATES[ONBOARDING_WELCOME_MAIL_TEMPLATE]).toBeDefined();
    expect(ONBOARDING_WELCOME_MAIL_TEMPLATE).toBe('kernel.onboarding.welcome');
  });

  it('renders Vietnamese welcome email with greeting, 3 steps, Vy intro, CTA button, and DOS ID footer', async () => {
    const mail = await render(base, 'Ludy');
    expect(mail).not.toBeNull();
    expect(mail?.subject).toBe('Chào mừng bạn đến với Ludy cùng Công ty <An Khang>');
    expect(mail?.text).toContain('Xin chào Nguyễn Minh <A>,');
    expect(mail?.text).toContain('1. ');
    expect(mail?.text).toContain('2. ');
    expect(mail?.text).toContain('3. ');
    expect(mail?.text).toContain('Làm quen với Vy:');
    expect(mail?.text).toContain('Mở Ludy: https://app.ludy.example/an-khang/overview');
    expect(mail?.text).toContain('Cài đặt thông báo: https://app.ludy.example/an-khang/notifications');
    expect(mail?.text).toContain('DOS ID');
    expect(mail?.html).toContain('lang="vi"');
    expect(mail?.html).toContain('background-color:#6d28d9');
    expect(mail?.html).toContain('href="https://app.ludy.example/an-khang/overview"');
    expect(mail?.html).toContain('href="https://app.ludy.example/an-khang/notifications"');
  });

  it('renders English welcome email with general greeting when displayName is null', async () => {
    const mail = await render({ ...base, displayName: null, language: 'en' }, 'CustomOS');
    expect(mail).not.toBeNull();
    expect(mail?.subject).toBe('Welcome to CustomOS with Công ty <An Khang>');
    expect(mail?.text).toContain('Hi there,');
    expect(mail?.text).toContain('Meet Vy:');
    expect(mail?.text).toContain('A human always approves money, outbound messages, and spend.');
    expect(mail?.text).toContain('Open CustomOS: https://app.ludy.example/an-khang/overview');
    expect(mail?.text).toContain('Notification settings: https://app.ludy.example/an-khang/notifications');
    expect(mail?.html).toContain('lang="en"');
  });

  it('tailors 3 quick-start steps to solo, team, firm, and defaults null to team', async () => {
    const solo = await render({ ...base, orgKind: 'solo', language: 'en' });
    const team = await render({ ...base, orgKind: 'team', language: 'en' });
    const firm = await render({ ...base, orgKind: 'firm', language: 'en' });
    const fallback = await render({ ...base, orgKind: null, language: 'en' });

    expect(solo?.text).toContain('solo defaults');
    expect(team?.text).toContain('Invite teammates');
    expect(firm?.text).toContain('legal entities or client workspaces');
    expect(fallback?.text).toBe(team?.text);
  });

  it('escapes HTML in org name and displayName', async () => {
    const mail = await render({
      ...base,
      org: '<script>alert("org")</script>',
      displayName: 'Bob & <img src=x onerror=1>',
    });
    expect(mail).not.toBeNull();
    expect(mail?.html).toContain('&lt;script&gt;alert(&quot;org&quot;)&lt;/script&gt;');
    expect(mail?.html).toContain('Bob &amp; &lt;img src=x onerror=1&gt;');
    expect(mail?.html).not.toContain('<script>');
    expect(mail?.html).not.toContain('<img');
  });

  it('clamps subject length to at most 200 UTF-16 code units without newlines', async () => {
    const mail = await render({ ...base, org: `${'A'.repeat(250)}\r\nBcc: evil@example.com` });
    expect(mail).not.toBeNull();
    expect(mail!.subject.length).toBeLessThanOrEqual(200);
    expect(mail!.subject).not.toMatch(/[\r\n\t]/);
  });

  it('contains zero em dashes in subject, text, and HTML across all language and orgKind variants', async () => {
    for (const language of ['vi', 'en'] as const) {
      for (const orgKind of ['solo', 'team', 'firm', null] as const) {
        const mail = await render({ ...base, org: 'An Khang', displayName: 'Minh', language, orgKind });
        expect(mail).not.toBeNull();
        expect(mail!.subject).not.toContain('\u2014');
        expect(mail!.text).not.toContain('\u2014');
        expect(mail!.html).not.toContain('\u2014');
      }
    }
  });

  it('rejects invalid paths, open redirects, and malformed payloads', async () => {
    expect(await render({ ...base, home: 'https://evil.example/a/overview' })).toBeNull();
    expect(await render({ ...base, home: '/an-khang/overview/../evil' })).toBeNull();
    expect(await render({ ...base, home: '/an-khang/other' })).toBeNull();
    expect(await render({ ...base, settings: 'https://evil.example/a/notifications' })).toBeNull();
    expect(await render({ ...base, settings: '/an-khang/notifications?x=1' })).toBeNull();
    expect(await render({ ...base, language: 'fr' })).toBeNull();
    expect(await render({ ...base, orgKind: 'enterprise' })).toBeNull();
    expect(await render({ ...base, org: '' })).toBeNull();
    expect(await render({ ...base, org: '   \n\t  ' })).toBeNull();
    expect(await render({ ...base, displayName: 'x'.repeat(121) })).toBeNull();
    expect(await render({})).toBeNull();
  });
});
