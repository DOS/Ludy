// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Projects Client Portals Slice 1 contracts & edge guard (Refs #5893, ADR-0062).
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import {
  PROJECT_PORTAL_EXPIRY_DAYS_DEFAULT,
  PROJECT_PORTAL_PAGE_PREFIX,
  PROJECT_PORTAL_TOKEN_PATTERN,
  zProjectPortalLinkCreateInput,
  zProjectPortalPublicView,
  zProjectPortalTaskAddInput,
} from '@ludy/kernel-contract';
import type { BlobStore, Runtime } from '@ludy/kernel-runtime';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { portalView } from '../src/projects-portal.ts';

const VALID_UUID = '00000000-0000-4000-8000-000000000001';
const VALID_TOKEN = 'A'.repeat(43);

describe('Projects Client Portals Slice 1 contracts & edge guard (#5893)', () => {
  it('validates 43-char base64url token shape and rejects malformed tokens before DB queries', async () => {
    expect(PROJECT_PORTAL_TOKEN_PATTERN.test(VALID_TOKEN)).toBe(true);
    expect(PROJECT_PORTAL_TOKEN_PATTERN.test('short')).toBe(false);
    expect(PROJECT_PORTAL_TOKEN_PATTERN.test(`${'A'.repeat(42)}=`)).toBe(false);

    const orgless = vi.fn();
    const fakeRuntime = { orgless } as unknown as Runtime;

    expect(await portalView(fakeRuntime, null)).toBeNull();
    expect(await portalView(fakeRuntime, {})).toBeNull();
    expect(await portalView(fakeRuntime, { token: 'too-short' })).toBeNull();
    expect(await portalView(fakeRuntime, { token: VALID_TOKEN, extra: 'field' })).toBeNull();
    expect(orgless).not.toHaveBeenCalled();
  });

  it('rejects NUL bytes, oversized email lists, and out-of-range expiry days', () => {
    expect(
      zProjectPortalLinkCreateInput.parse({
        projectId: VALID_UUID,
        label: '  Acme Q4  ',
      }),
    ).toMatchObject({
      label: 'Acme Q4',
      expiresInDays: PROJECT_PORTAL_EXPIRY_DAYS_DEFAULT,
      showDueDate: true,
      allowClientFeedback: false,
    });

    expect(
      zProjectPortalLinkCreateInput.safeParse({
        projectId: VALID_UUID,
        label: 'Bad\u0000Label',
      }).success,
    ).toBe(false);

    expect(
      zProjectPortalLinkCreateInput.safeParse({
        projectId: VALID_UUID,
        label: 'Acme',
        expiresInDays: 0,
      }).success,
    ).toBe(false);

    expect(
      zProjectPortalLinkCreateInput.safeParse({
        projectId: VALID_UUID,
        label: 'Acme',
        expiresInDays: 366,
      }).success,
    ).toBe(false);

    expect(
      zProjectPortalLinkCreateInput.safeParse({
        projectId: VALID_UUID,
        label: 'Acme',
        allowedEmails: Array.from({ length: 11 }, (_, i) => `u${i}@example.com`),
      }).success,
    ).toBe(false);

    expect(
      zProjectPortalTaskAddInput.safeParse({
        portalLinkId: VALID_UUID,
        taskId: VALID_UUID,
        clientTitle: 'Deliverable\u00001',
      }).success,
    ).toBe(false);
  });

  it('enforces strict output schemas on public portal view responses', () => {
    const otpRequired = zProjectPortalPublicView.safeParse({
      requiresEmailOtp: true,
      org: 'Acme Co',
      brand: null,
      expiresAt: '2026-12-31T00:00:00.000Z',
    });
    expect(otpRequired.success).toBe(true);

    const leakedOtpTasks = zProjectPortalPublicView.safeParse({
      requiresEmailOtp: true,
      org: 'Acme Co',
      brand: null,
      expiresAt: '2026-12-31T00:00:00.000Z',
      tasks: [],
    });
    expect(leakedOtpTasks.success).toBe(false);

    const openWithExtraField = zProjectPortalPublicView.safeParse({
      requiresEmailOtp: false,
      org: 'Acme Co',
      brand: null,
      portalLabel: 'Acme Q4',
      expiresAt: '2026-12-31T00:00:00.000Z',
      showDueDate: true,
      allowClientFeedback: false,
      tasks: [
        {
          id: VALID_UUID,
          title: 'Design homepage',
          summary: null,
          status: 'in_progress',
          due: '2026-12-15T00:00:00.000Z',
          internalNotes: 'secret',
        },
      ],
    });
    expect(openWithExtraField.success).toBe(false);
  });

  it('serves /-/portal/:token SPA shell with signCsp, no-store, no-referrer, nosniff, and noindex', async () => {
    const webDist = mkdtempSync(join(tmpdir(), 'ludy-portal-spa-'));
    try {
      writeFileSync(join(webDist, 'index.html'), '<!doctype html><title>Ludy</title>');
      const config = loadConfig({
        DATABASE_URL: 'postgres://localhost/x',
        AUTH_JWT_SECRET: 'x'.repeat(32),
        AUTH_ISSUER: 'ludy-auth',
        AUTH_SESSION_CHECK: 'off',
        PUBLIC_URL: 'http://localhost:8080/',
        STATUS_FILE: join(webDist, 'status.json').replace(/^[A-Za-z]:[\\/]/, '/').replace(/\\/g, '/'),
        WEB_DIST: webDist,
        TURNSTILE_SITE_KEY: '1x00000000000000000000AA',
        TURNSTILE_SECRET: '1x0000000000000000000000000000000AA',
      });
      const fakeRuntime = {
        installed: () => true,
        modules: () => ['kernel', 'projects'],
      } as unknown as Runtime;
      const app = createHttpApp({
        config,
        runtime: fakeRuntime,
        store: {} as BlobStore,
        authenticate: async () => {
          throw new Error('unused');
        },
        pool: {} as pg.Pool,
        aiEnabled: false,
      });

      const portalRes = await app.request(`${PROJECT_PORTAL_PAGE_PREFIX}/${VALID_TOKEN}`);
      expect(portalRes.status).toBe(200);
      expect(portalRes.headers.get('cache-control')).toBe('no-store');
      expect(portalRes.headers.get('referrer-policy')).toBe('no-referrer');
      expect(portalRes.headers.get('x-content-type-options')).toBe('nosniff');
      expect(portalRes.headers.get('x-robots-tag')).toBe('noindex, nofollow');
      expect(portalRes.headers.get('content-security-policy')).not.toContain('challenges.cloudflare.com');

      const rootRes = await app.request('/');
      expect(rootRes.status).toBe(200);
      expect(rootRes.headers.get('content-security-policy')).toContain('challenges.cloudflare.com');
      expect(rootRes.headers.get('cache-control')).not.toBe('no-store');
      expect(rootRes.headers.get('x-robots-tag')).toBeNull();
    } finally {
      rmSync(webDist, { recursive: true, force: true });
    }
  });
});
