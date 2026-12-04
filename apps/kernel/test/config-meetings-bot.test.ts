// SPDX-License-Identifier: AGPL-3.0-only
// The meeting bot's boot rule (#6081, ADR-0052 L4b): MEETINGS_BOT=on refuses to start unless MEETINGS_BOT_ZOOM_RTMS=on too, so the bot is never switched on before the stream addresses of its grant are checked.
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.ts';

const BASE = {
  DATABASE_URL: 'postgres://localhost/x',
  AUTH_JWT_SECRET: 'unit-test-jwt-secret-0123456789abcdef',
  AUTH_ISSUER: 'crove-auth',
};
const ZOOM_RTMS = {
  ZOOM_OAUTH_CLIENT_ID: 'zoomtestclient01',
  ZOOM_OAUTH_CLIENT_SECRET: 'test-only-not-real',
  ZOOM_WEBHOOK_SECRET_TOKEN: 'zoom-secret-token-not-real-0001',
};

describe('the meeting bot switches (#6081)', () => {
  it('are both off by default', () => {
    const config = loadConfig({ ...BASE });
    expect([config.MEETINGS_BOT, config.MEETINGS_BOT_ZOOM_RTMS]).toEqual(['off', 'off']);
  });

  it('refuses to boot with the bot on and its Zoom part off, and boots with both on', () => {
    expect(() => loadConfig({ ...BASE, MEETINGS_BOT: 'on' })).toThrow(/MEETINGS_BOT=on needs MEETINGS_BOT_ZOOM_RTMS=on/);
    expect(() => loadConfig({ ...BASE, MEETINGS_BOT: 'on', MEETINGS_BOT_ZOOM_RTMS: 'off' })).toThrow(/MEETINGS_BOT_ZOOM_RTMS=on/);
    expect(loadConfig({ ...BASE, ...ZOOM_RTMS, MEETINGS_BOT: 'on', MEETINGS_BOT_ZOOM_RTMS: 'on' }).MEETINGS_BOT).toBe('on');
    // The Zoom part alone does nothing.
    expect(loadConfig({ ...BASE, ...ZOOM_RTMS, MEETINGS_BOT_ZOOM_RTMS: 'on' }).MEETINGS_BOT).toBe('off');
  });
});
