// SPDX-License-Identifier: AGPL-3.0-only
// Canonical MAIL_GMAIL_* / MAIL_OUTLOOK_* OAuth env vars with backward-compatible CRM_* fallback (#13976).
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { loadConfig, resolveMailOAuthConfig } from '../src/config.ts';

const BASE = {
  DATABASE_URL: 'postgres://localhost/x',
  AUTH_JWT_SECRET: 'x'.repeat(32),
  AUTH_ISSUER: 'crove-auth',
  WEB_DIST: '/nonexistent',
};

const MAIL_GMAIL = {
  MAIL_GMAIL_CLIENT_ID: '123456789012-mailtestclient.apps.googleusercontent.com',
  MAIL_GMAIL_CLIENT_SECRET: 'mail-gmail-secret-test',
};
const CRM_GMAIL = {
  CRM_GMAIL_CLIENT_ID: '987654321098-crmtestclient.apps.googleusercontent.com',
  CRM_GMAIL_CLIENT_SECRET: 'crm-gmail-secret-test',
};
const MAIL_OUTLOOK = {
  MAIL_OUTLOOK_CLIENT_ID: '11111111-2222-4333-8444-555555555555',
  MAIL_OUTLOOK_CLIENT_SECRET: 'mail-outlook-secret-test',
};
const CRM_OUTLOOK = {
  CRM_OUTLOOK_CLIENT_ID: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
  CRM_OUTLOOK_CLIENT_SECRET: 'crm-outlook-secret-test',
};

describe('MAIL_GMAIL_* / MAIL_OUTLOOK_* OAuth config (#13976)', () => {
  it('leaves both providers unconfigured when neither MAIL_* nor CRM_* is set', () => {
    const resolved = resolveMailOAuthConfig(loadConfig({ ...BASE }));
    expect(resolved).toEqual({});
  });

  it('enables Ludy Mail OAuth from canonical MAIL_* vars when CRM_* is unset', () => {
    const config = loadConfig({
      ...BASE,
      ...MAIL_GMAIL,
      ...MAIL_OUTLOOK,
      MAIL_OUTLOOK_TENANT: 'organizations',
    });
    expect(resolveMailOAuthConfig(config)).toEqual({
      gmail: {
        clientId: MAIL_GMAIL.MAIL_GMAIL_CLIENT_ID,
        clientSecret: MAIL_GMAIL.MAIL_GMAIL_CLIENT_SECRET,
      },
      outlook: {
        clientId: MAIL_OUTLOOK.MAIL_OUTLOOK_CLIENT_ID,
        clientSecret: MAIL_OUTLOOK.MAIL_OUTLOOK_CLIENT_SECRET,
        tenant: 'organizations',
      },
    });
  });

  it('falls back seamlessly to CRM_* vars when MAIL_* is unset', () => {
    const config = loadConfig({
      ...BASE,
      ...CRM_GMAIL,
      ...CRM_OUTLOOK,
      CRM_OUTLOOK_TENANT: 'contoso.onmicrosoft.com',
    });
    expect(resolveMailOAuthConfig(config)).toEqual({
      gmail: {
        clientId: CRM_GMAIL.CRM_GMAIL_CLIENT_ID,
        clientSecret: CRM_GMAIL.CRM_GMAIL_CLIENT_SECRET,
      },
      outlook: {
        clientId: CRM_OUTLOOK.CRM_OUTLOOK_CLIENT_ID,
        clientSecret: CRM_OUTLOOK.CRM_OUTLOOK_CLIENT_SECRET,
        tenant: 'contoso.onmicrosoft.com',
      },
    });
  });

  it('prefers MAIL_* over CRM_* when both are configured and defaults MAIL_OUTLOOK_TENANT to common', () => {
    const withTenant = loadConfig({
      ...BASE,
      ...MAIL_GMAIL,
      ...CRM_GMAIL,
      ...MAIL_OUTLOOK,
      ...CRM_OUTLOOK,
      MAIL_OUTLOOK_TENANT: 'mail.example.com',
      CRM_OUTLOOK_TENANT: 'crm.example.com',
    });
    expect(resolveMailOAuthConfig(withTenant)).toEqual({
      gmail: {
        clientId: MAIL_GMAIL.MAIL_GMAIL_CLIENT_ID,
        clientSecret: MAIL_GMAIL.MAIL_GMAIL_CLIENT_SECRET,
      },
      outlook: {
        clientId: MAIL_OUTLOOK.MAIL_OUTLOOK_CLIENT_ID,
        clientSecret: MAIL_OUTLOOK.MAIL_OUTLOOK_CLIENT_SECRET,
        tenant: 'mail.example.com',
      },
    });

    const withoutMailTenant = loadConfig({
      ...BASE,
      ...MAIL_OUTLOOK,
      ...CRM_OUTLOOK,
      CRM_OUTLOOK_TENANT: 'crm.example.com',
    });
    expect(resolveMailOAuthConfig(withoutMailTenant).outlook?.tenant).toBe('common');
  });

  it('rejects half-configured pairs and malformed ids or tenants', () => {
    expect(() => loadConfig({ ...BASE, MAIL_GMAIL_CLIENT_ID: MAIL_GMAIL.MAIL_GMAIL_CLIENT_ID })).toThrow(
      /both MAIL_GMAIL_CLIENT_ID and MAIL_GMAIL_CLIENT_SECRET/,
    );
    expect(() => loadConfig({ ...BASE, MAIL_GMAIL_CLIENT_SECRET: MAIL_GMAIL.MAIL_GMAIL_CLIENT_SECRET })).toThrow(
      /both MAIL_GMAIL_CLIENT_ID and MAIL_GMAIL_CLIENT_SECRET/,
    );
    expect(() =>
      loadConfig({ ...BASE, MAIL_GMAIL_CLIENT_ID: MAIL_GMAIL.MAIL_GMAIL_CLIENT_ID, CRM_GMAIL_CLIENT_SECRET: CRM_GMAIL.CRM_GMAIL_CLIENT_SECRET }),
    ).toThrow(/both MAIL_GMAIL_CLIENT_ID and MAIL_GMAIL_CLIENT_SECRET/);
    expect(() =>
      loadConfig({ ...BASE, MAIL_GMAIL_CLIENT_ID: 'not-a-google-id', MAIL_GMAIL_CLIENT_SECRET: 'secret' }),
    ).toThrow(/MAIL_GMAIL_CLIENT_ID is the client id/);

    expect(() => loadConfig({ ...BASE, MAIL_OUTLOOK_CLIENT_ID: MAIL_OUTLOOK.MAIL_OUTLOOK_CLIENT_ID })).toThrow(
      /both MAIL_OUTLOOK_CLIENT_ID and MAIL_OUTLOOK_CLIENT_SECRET/,
    );
    expect(() => loadConfig({ ...BASE, MAIL_OUTLOOK_CLIENT_SECRET: MAIL_OUTLOOK.MAIL_OUTLOOK_CLIENT_SECRET })).toThrow(
      /both MAIL_OUTLOOK_CLIENT_ID and MAIL_OUTLOOK_CLIENT_SECRET/,
    );
    expect(() =>
      loadConfig({ ...BASE, MAIL_OUTLOOK_CLIENT_ID: MAIL_OUTLOOK.MAIL_OUTLOOK_CLIENT_ID, CRM_OUTLOOK_CLIENT_SECRET: CRM_OUTLOOK.CRM_OUTLOOK_CLIENT_SECRET }),
    ).toThrow(/both MAIL_OUTLOOK_CLIENT_ID and MAIL_OUTLOOK_CLIENT_SECRET/);
    expect(() =>
      loadConfig({ ...BASE, MAIL_OUTLOOK_CLIENT_ID: 'not-a-uuid', MAIL_OUTLOOK_CLIENT_SECRET: 'secret' }),
    ).toThrow(/MAIL_OUTLOOK_CLIENT_ID is the application/);
    expect(() => loadConfig({ ...BASE, MAIL_OUTLOOK_TENANT: 'invalid tenant!' })).toThrow(
      /MAIL_OUTLOOK_TENANT is common/,
    );
  });

  it('requires https APP_URL/PUBLIC_URL on a public deployment when MAIL_* OAuth vars are set', () => {
    const publicHttpBase = {
      ...BASE,
      PUBLIC_URL: 'http://api.example.com',
      AUTH_SESSION_CHECK: 'jwt',
      PUBLIC_AUTH_URL: 'https://auth.example.test',
    };
    expect(() => loadConfig({ ...publicHttpBase, ...MAIL_GMAIL })).toThrow(/MAIL_\*/);
    expect(() => loadConfig({ ...publicHttpBase, ...MAIL_OUTLOOK })).toThrow(/MAIL_\*/);
    expect(
      resolveMailOAuthConfig(loadConfig({ ...publicHttpBase, PUBLIC_URL: 'https://api.example.com', ...MAIL_GMAIL })).gmail
        ?.clientId,
    ).toBe(MAIL_GMAIL.MAIL_GMAIL_CLIENT_ID);
  });

  it('passes MAIL_* variables through docker-compose.yml and documents them in .env.example without clobbering CRM_OUTLOOK_TENANT', () => {
    const compose = readFileSync(fileURLToPath(new URL('../../../docker-compose.yml', import.meta.url)), 'utf8');
    const envExample = readFileSync(fileURLToPath(new URL('../../../.env.example', import.meta.url)), 'utf8');
    for (const key of [
      'MAIL_GMAIL_CLIENT_ID',
      'MAIL_GMAIL_CLIENT_SECRET',
      'MAIL_OUTLOOK_CLIENT_ID',
      'MAIL_OUTLOOK_CLIENT_SECRET',
      'MAIL_OUTLOOK_TENANT',
    ]) {
      expect(compose).toContain(`${key}: \${${key}:-}`);
      expect(envExample).toContain(`${key}=`);
    }
    expect(compose).toContain('CRM_OUTLOOK_TENANT: ${CRM_OUTLOOK_TENANT:-common}');
  });
});
