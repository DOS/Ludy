// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { cleanDigestDecisions } from '../src/digest.ts';

describe('cleanDigestDecisions', () => {
  it('keeps real decisions and drops BOM, no-break-space and blank ones', () => {
    expect(cleanDigestDecisions(['Ship it', '﻿', '  ', '   ', ''])).toEqual(['Ship it']);
  });
  it('never throws on null, objects or non-string entries', () => {
    expect(cleanDigestDecisions(null)).toEqual([]);
    expect(cleanDigestDecisions({ a: 1 })).toEqual([]);
    expect(cleanDigestDecisions([1, null, 'ok'])).toEqual(['ok']);
  });
});
