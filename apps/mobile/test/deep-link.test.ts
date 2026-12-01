// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { parseNativePushRoute } from '../src/push/deep-link.ts';

const MEETING_ID = '01950000-0000-7000-8000-000000000042';

describe('parseNativePushRoute for /o/<slug>/meetings/<uuid>', () => {
  it('parses valid meeting deep-link paths with normalized orgSlug and lowercase UUID', () => {
    expect(parseNativePushRoute({ path: `/o/Cong-Ty-A/meetings/${MEETING_ID.toUpperCase()}` })).toEqual({
      kind: 'meeting',
      orgSlug: 'cong-ty-a',
      meetingId: MEETING_ID,
    });

    expect(parseNativePushRoute({ path: `  /o/acme-co/meetings/${MEETING_ID}?tab=minutes  ` })).toEqual({
      kind: 'meeting',
      orgSlug: 'acme-co',
      meetingId: MEETING_ID,
    });
  });

  it('rejects malformed meeting UUIDs, extra path segments, external URLs, and path traversal/injection attempts', () => {
    expect(parseNativePushRoute({ path: '/o/acme/meetings' })).toBeNull();
    expect(parseNativePushRoute({ path: '/o/acme/meetings/not-a-uuid' })).toBeNull();
    expect(parseNativePushRoute({ path: `/o/acme/meetings/${MEETING_ID}/transcript` })).toBeNull();
    expect(parseNativePushRoute({ path: `https://evil.example/o/acme/meetings/${MEETING_ID}` })).toBeNull();
    expect(parseNativePushRoute({ path: `//evil.example/o/acme/meetings/${MEETING_ID}` })).toBeNull();
    expect(parseNativePushRoute({ path: `/o/acme/../other/meetings/${MEETING_ID}` })).toBeNull();
    expect(parseNativePushRoute({ path: `/o/acme/%2e%2e/other/meetings/${MEETING_ID}` })).toBeNull();
    expect(parseNativePushRoute({ path: `/o/acme\\other/meetings/${MEETING_ID}` })).toBeNull();
    expect(parseNativePushRoute({ path: `/o/acme/meetings\n/${MEETING_ID}` })).toBeNull();
    expect(parseNativePushRoute({ path: `/o/acme/meetings/${MEETING_ID}\r\nfoo` })).toBeNull();
  });
});
