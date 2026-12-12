// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { isAutomated } from '../src/short-link.ts';

describe('short link redirect (#706, #8199)', () => {
  it('counts people including Zalo, Messenger, and Telegram in-app browsers, not link previews, mail scanners, or scripts', () => {
    for (const human of [
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)',
      'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/120.0 Mobile Safari/537.36 Zalo android/240501 ZaloTheme/light',
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Zalo iOS/240501',
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 Mobile/21E236 [FBAN/FBIOS;FBAV/455.0.0.0;]',
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Telegram/10.9',
    ]) {
      expect(isAutomated(human), human).toBe(false);
    }
    for (const agent of [
      'facebookexternalhit/1.1',
      'Zalo',
      'Zalo-Bot/1.0',
      'WhatsApp/2.23.20.0 A',
      'Discordbot/2.0',
      'Googlebot/2.1',
      'curl/8.4',
      'TelegramBot (like TwitterBot)',
      'Mozilla/5.0 SafeLinks',
      'Mozilla/5.0 (via ggpht.com GoogleImageProxy)',
      undefined,
      '',
    ]) {
      expect(isAutomated(agent), String(agent)).toBe(true);
    }
  });
});
