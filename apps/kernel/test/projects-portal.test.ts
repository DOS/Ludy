// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Projects Client Portals Slice 1 contracts & edge guard (Refs #5893, ADR-0062).
import { describe, expect, it, vi } from 'vitest';
import {
  PROJECT_PORTAL_EXPIRY_DAYS_DEFAULT,
  PROJECT_PORTAL_TOKEN_PATTERN,
  zProjectPortalLinkCreateInput,
  zProjectPortalPublicView,
  zProjectPortalTaskAddInput,
} from '@ludy/kernel-contract';
import type { Runtime } from '@ludy/kernel-runtime';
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
});
