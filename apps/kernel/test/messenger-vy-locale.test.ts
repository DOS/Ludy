// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { buildVyMessengerSystemPrompt } from '../src/messenger-vy.ts';

describe('Vy Messenger locale-aware system prompt (#11156)', () => {
  it('passes countryCode, localizationPack, and baseCurrency for Global orgs without Vietnam tax framing', () => {
    const prompt = buildVyMessengerSystemPrompt({
      countryCode: 'US',
      localizationPack: 'global',
      baseCurrency: 'USD',
    });
    expect(prompt).toContain('country US');
    expect(prompt).toContain('localization pack: global');
    expect(prompt).toContain('base currency: USD');
    expect(prompt).toContain('do not cite Vietnam-specific tax circulars');
    expect(prompt).not.toContain('Vietnamese OPCs');
  });

  it('keeps Vietnam framing and VND currency for Vietnam orgs', () => {
    const prompt = buildVyMessengerSystemPrompt({
      countryCode: 'VN',
      localizationPack: 'vn',
      baseCurrency: 'VND',
    });
    expect(prompt).toContain('Vietnamese OPCs and SMEs');
    expect(prompt).toContain('country VN');
    expect(prompt).toContain('localization pack: vn');
    expect(prompt).toContain('base currency: VND');
  });
});
