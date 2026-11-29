// SPDX-License-Identifier: AGPL-3.0-only
// The DNS reader of the sender domain check (issue #540): a resolver that does not answer is "could not read", never "no record".
import { describe, expect, it } from 'vitest';
import { createDnsTxtReader } from '../src/dns.ts';

describe('createDnsTxtReader', () => {
  it('answers ok: false when the resolver does not answer, so a check never reads an outage as missing records', async () => {
    // A loopback port nothing listens on: the query is refused or times out, in well under a second.
    const reader = createDnsTxtReader({ servers: ['127.0.0.1:1'], timeoutMs: 200 });
    expect(await reader.readTxt('congty.vn')).toEqual({ ok: false });
  });
});
