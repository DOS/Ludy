// SPDX-License-Identifier: AGPL-3.0-only
// What a re-rendered landing page form keeps of the visitor's input (#12310).
import { describe, expect, it } from 'vitest';
import { landingValuesForView } from '../src/landing-page-http.ts';

const view = { pageId: '11111111-1111-4111-8111-111111111111', pageUpdatedAt: '2026-12-24T01:02:03.456Z' };
const values = { name: 'An', phone: '0901234567', consent: true, emailMarketingConsent: true };

describe('landingValuesForView', () => {
  it('keeps everything for the same page version', () => {
    expect(landingValuesForView(values, view, view)).toEqual(values);
  });

  it('clears consent when the page version changed or is missing', () => {
    const typed = { name: 'An', phone: '0901234567' };
    expect(landingValuesForView(values, { pageId: view.pageId, pageUpdatedAt: '2026-12-23T00:00:00.000Z' }, view)).toEqual(typed);
    expect(landingValuesForView(values, { pageId: view.pageId }, view)).toEqual(typed);
  });

  it('drops everything when the submission names another page or none', () => {
    expect(landingValuesForView(values, { ...view, pageId: '22222222-2222-4222-8222-222222222222' }, view)).toEqual({});
    expect(landingValuesForView(values, {}, view)).toEqual({});
  });
});
