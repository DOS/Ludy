// SPDX-License-Identifier: AGPL-3.0-only
// Behavioural loadConfig tests for ADS_LIVE_LAUNCH (#2560, ADR-0043): off by default, refused on any public PUBLIC_URL,
// and allowed on local URLs for the owner's own live check.
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.ts';

const BASE = {
  DATABASE_URL: 'postgres://localhost/x',
  AUTH_JWT_SECRET: 'unit-test-jwt-secret-0123456789abcdef',
  AUTH_ISSUER: 'crove-auth',
  WEB_DIST: '/nonexistent',
};

const PUBLIC_DEPLOYMENT = {
  PUBLIC_URL: 'https://books.example.com',
  PUBLIC_AUTH_URL: 'https://auth.example.com/auth/v1',
  LUDY_CONTEXT_TOKEN_KEY: Buffer.alloc(48, 5).toString('base64'),
  EXPORT_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
  AUTH_AUTOCONFIRM: 'false',
};

describe('ADS_LIVE_LAUNCH in loadConfig (#2560)', () => {
  it('defaults to false on both local and public deployments', () => {
    expect(loadConfig(BASE).ADS_LIVE_LAUNCH).toBe('false');
    expect(loadConfig({ ...BASE, ...PUBLIC_DEPLOYMENT }).ADS_LIVE_LAUNCH).toBe('false');
    expect(loadConfig({ ...BASE, ...PUBLIC_DEPLOYMENT, ADS_LIVE_LAUNCH: 'false' }).ADS_LIVE_LAUNCH).toBe('false');
  });

  it('refuses ADS_LIVE_LAUNCH=true on a public PUBLIC_URL', () => {
    expect(() => loadConfig({ ...BASE, ...PUBLIC_DEPLOYMENT, ADS_LIVE_LAUNCH: 'true' })).toThrow(/ADS_LIVE_LAUNCH=true/);
    expect(() => loadConfig({ ...BASE, ...PUBLIC_DEPLOYMENT, PUBLIC_URL: 'http://books.example.com', ADS_LIVE_LAUNCH: 'true' })).toThrow(/ADS_LIVE_LAUNCH=true/);
  });

  it('allows ADS_LIVE_LAUNCH=true on a local PUBLIC_URL for the owner\'s live check, and rejects invalid values', () => {
    expect(loadConfig({ ...BASE, PUBLIC_URL: 'http://localhost:8080', ADS_LIVE_LAUNCH: 'true' }).ADS_LIVE_LAUNCH).toBe('true');
    expect(loadConfig({ ...BASE, PUBLIC_URL: 'http://127.0.0.1:8080', ADS_LIVE_LAUNCH: 'true' }).ADS_LIVE_LAUNCH).toBe('true');
    expect(() => loadConfig({ ...BASE, ADS_LIVE_LAUNCH: 'yes' })).toThrow();
    expect(() => loadConfig({ ...BASE, ADS_LIVE_LAUNCH: '1' })).toThrow();
  });
});
