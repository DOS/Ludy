// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for eSign Wave 37A-2 External Template Catalog UI helpers (#11284).
import { describe, expect, it } from 'vitest';
import {
  canManageTemplateCatalog,
  validateCatalogSourceForm,
} from '../src/components/sign/sign-template-catalog-settings-card.tsx';

describe('SignTemplateCatalogSettingsCard helpers (#11284)', () => {
  it('allows only owner and admin roles to manage external catalog sources', () => {
    expect(canManageTemplateCatalog('owner')).toBe(true);
    expect(canManageTemplateCatalog('admin')).toBe(true);
    expect(canManageTemplateCatalog('member')).toBe(false);
    expect(canManageTemplateCatalog('viewer')).toBe(false);
    expect(canManageTemplateCatalog(null)).toBe(false);
    expect(canManageTemplateCatalog(undefined)).toBe(false);
  });

  it('validates catalog source name and strict HTTPS baseUrl', () => {
    expect(
      validateCatalogSourceForm({
        name: 'luat.app',
        baseUrl: 'https://luat.app/api/ludy-catalog',
      }),
    ).toBeNull();

    expect(
      validateCatalogSourceForm({
        name: '   ',
        baseUrl: 'https://luat.app/api/ludy-catalog',
      }),
    ).not.toBeNull();

    expect(
      validateCatalogSourceForm({
        name: 'Insecure HTTP',
        baseUrl: 'http://luat.app/api/ludy-catalog',
      }),
    ).not.toBeNull();

    expect(
      validateCatalogSourceForm({
        name: 'With Userinfo',
        baseUrl: 'https://user:pass@luat.app/api',
      }),
    ).not.toBeNull();

    expect(
      validateCatalogSourceForm({
        name: 'Custom Port',
        baseUrl: 'https://luat.app:8443/api',
      }),
    ).not.toBeNull();

    expect(
      validateCatalogSourceForm({
        name: 'With Query',
        baseUrl: 'https://luat.app/api?token=123',
      }),
    ).not.toBeNull();
  });
});
