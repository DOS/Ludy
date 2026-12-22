// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for apps/extension/src/api.ts hardening (#11573):
// getter/Proxy-safe reads, bounded own-key iteration, strict Gregorian timestamps,
// full Unicode/NFC/combining-mark/ZWJ hygiene, and grant URL / Retry-After / failure() bounds.
import { describe, expect, it, vi } from 'vitest';
import {
  assertGrantUrl,
  createClient,
  LudyError,
  parseRetryAfterMs,
  readExchangeCodeResponse,
  readLinkTargets,
  readMeResponse,
  readUploadGrant,
  sanitizeLinkTargetName,
} from '../src/api.ts';

const MEETING_ID = '11111111-1111-4111-8111-111111111111';
const PROJECT_ID = '22222222-2222-4222-8222-222222222222';
const PARTY_ID = '33333333-3333-4333-8333-333333333333';
const VALID_EXPIRES_AT = '2027-01-01T00:00:00.000Z';

function withThrowingGetter<T extends object>(base: T, key: string): T {
  const clone = Object.defineProperties({}, Object.getOwnPropertyDescriptors(base)) as T;
  Object.defineProperty(clone, key, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(`boom:${key}`);
    },
  });
  return clone;
}

function makeHostileProxies(): unknown[] {
  const { proxy: revoked, revoke } = Proxy.revocable({}, {});
  revoke();

  const throwingProto = new Proxy(
    {},
    {
      getPrototypeOf() {
        throw new Error('proto trap exploded');
      },
    },
  );

  const throwingOwnKeys = new Proxy(
    {},
    {
      ownKeys() {
        throw new Error('ownKeys trap exploded');
      },
    },
  );

  const throwingDescriptor = new Proxy(
    {},
    {
      getOwnPropertyDescriptor() {
        throw new Error('descriptor trap exploded');
      },
    },
  );

  return [revoked, throwingProto, throwingOwnKeys, throwingDescriptor];
}

function makeSparseArray<T>(length: number, entries: Array<[number, T]>): T[] {
  const arr: T[] = [];
  arr.length = length;
  for (const [index, value] of entries) {
    arr[index] = value;
  }
  return arr;
}

function makeThrowingIndexArray<T>(items: T[], badIndex: number): T[] {
  const arr = [...items];
  Object.defineProperty(arr, badIndex, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(`boom:index:${badIndex}`);
    },
  });
  return arr;
}

describe('api.ts getter-safe and Proxy-safe guards (#11573)', () => {
  const validExchange = {
    token: 'crx_tok_1',
    tokenId: 'tok-1',
    orgId: 'org-1',
    scopes: ['meetings'],
    expiresAt: VALID_EXPIRES_AT,
  };

  const validMe = {
    tokenId: 'tok-1',
    orgId: 'org-1',
    orgName: 'Công ty Ludy',
    scopes: ['meetings'],
    expiresAt: VALID_EXPIRES_AT,
    features: { meetings: true },
  };

  const validGrant = {
    uploadId: 'u-1',
    url: 'https://bucket.example/stage',
    fields: { key: 'k' },
  };

  it('fails closed on revoked Proxies and throwing Proxy traps across parsers', () => {
    for (const hostile of makeHostileProxies()) {
      expect(() => readExchangeCodeResponse(hostile)).toThrow(LudyError);
      expect(() => readMeResponse(hostile)).toThrow(LudyError);
      expect(() => readUploadGrant(hostile)).toThrow(LudyError);
      expect(readLinkTargets(hostile)).toBeNull();
    }

    const { proxy: revokedArray, revoke: revokeArray } = Proxy.revocable([], {});
    revokeArray();
    expect(() => readExchangeCodeResponse({ ...validExchange, scopes: revokedArray })).toThrow(LudyError);
    expect(() => readMeResponse({ ...validMe, scopes: revokedArray })).toThrow(LudyError);
    expect(readLinkTargets({ json: { projects: revokedArray, parties: [] } })).toBeNull();
    expect(readLinkTargets({ json: { projects: [], parties: revokedArray } })).toBeNull();

    // Direct ownKeys trap coverage inside nested features and fields objects.
    const throwingOwnKeys = new Proxy(
      {},
      {
        ownKeys() {
          throw new Error('nested ownKeys trap exploded');
        },
      },
    );
    expect(() => readMeResponse({ ...validMe, features: throwingOwnKeys })).toThrow(LudyError);
    expect(() => readUploadGrant({ ...validGrant, fields: throwingOwnKeys })).toThrow(LudyError);
  });

  it('fails closed on throwing getters across response parsers and optional fields', () => {
    for (const key of ['token', 'tokenId', 'orgId', 'scopes', 'expiresAt']) {
      expect(() => readExchangeCodeResponse(withThrowingGetter(validExchange, key)), key).toThrow(LudyError);
    }

    for (const key of ['tokenId', 'orgId', 'orgName', 'scopes', 'expiresAt', 'features']) {
      expect(() => readMeResponse(withThrowingGetter(validMe, key)), key).toThrow(LudyError);
    }
    expect(() =>
      readMeResponse({ ...validMe, features: withThrowingGetter({ meetings: true }, 'meetings') }),
    ).toThrow(LudyError);

    for (const key of ['uploadId', 'url', 'fields']) {
      expect(() => readUploadGrant(withThrowingGetter(validGrant, key)), key).toThrow(LudyError);
    }
    expect(() =>
      readUploadGrant({ ...validGrant, fields: withThrowingGetter({ key: 'k' }, 'key') }),
    ).toThrow(LudyError);

    expect(readLinkTargets(withThrowingGetter({ json: { projects: [], parties: [] } }, 'json'))).toBeNull();
    expect(readLinkTargets({ json: withThrowingGetter({ projects: [], parties: [] }, 'projects') })).toBeNull();
    expect(readLinkTargets({ json: withThrowingGetter({ projects: [], parties: [] }, 'parties') })).toBeNull();
    expect(
      readLinkTargets({
        json: { projects: [withThrowingGetter({ id: PROJECT_ID, name: 'A' }, 'id')], parties: [] },
      }),
    ).toBeNull();
    expect(
      readLinkTargets({
        json: { projects: [], parties: [withThrowingGetter({ id: PARTY_ID, name: 'B' }, 'name')] },
      }),
    ).toBeNull();
  });

  it('caps own-key count before reading any values in readMeResponse.features and readUploadGrant.fields', () => {
    let featureReads = 0;
    const hugeFeatures: Record<string, unknown> = {};
    for (let i = 0; i < 129; i += 1) {
      Object.defineProperty(hugeFeatures, `f${i}`, {
        enumerable: true,
        configurable: true,
        get() {
          featureReads += 1;
          return true;
        },
      });
    }
    expect(() => readMeResponse({ ...validMe, features: hugeFeatures })).toThrow(LudyError);
    expect(featureReads).toBe(0);

    let fieldReads = 0;
    const hugeFields: Record<string, unknown> = {};
    for (let i = 0; i < 65; i += 1) {
      Object.defineProperty(hugeFields, `x-k-${i}`, {
        enumerable: true,
        configurable: true,
        get() {
          fieldReads += 1;
          return 'v';
        },
      });
    }
    expect(() => readUploadGrant({ ...validGrant, fields: hugeFields })).toThrow(LudyError);
    expect(fieldReads).toBe(0);
  });

  it('rejects sparse arrays and throwing array getters in scopes, linkTargets, and config().modules', async () => {
    const sparseScopes = makeSparseArray<string>(2, [[0, 'meetings']]);
    const throwingScopes = makeThrowingIndexArray(['meetings', 'notes'], 1);

    expect(() => readExchangeCodeResponse({ ...validExchange, scopes: sparseScopes })).toThrow(LudyError);
    expect(() => readExchangeCodeResponse({ ...validExchange, scopes: throwingScopes })).toThrow(LudyError);
    expect(() => readMeResponse({ ...validMe, scopes: sparseScopes })).toThrow(LudyError);
    expect(() => readMeResponse({ ...validMe, scopes: throwingScopes })).toThrow(LudyError);

    const sparseTargets = makeSparseArray<{ id: string; name: string }>(2, [[0, { id: PROJECT_ID, name: 'A' }]]);
    const throwingTargets = makeThrowingIndexArray([{ id: PROJECT_ID, name: 'A' }], 0);
    expect(readLinkTargets({ json: { projects: sparseTargets, parties: [] } })).toBeNull();
    expect(readLinkTargets({ json: { projects: throwingTargets, parties: [] } })).toBeNull();

    const sparseModules = makeSparseArray<unknown>(3, [
      [0, 'meetings'],
      [2, 'notes'],
    ]);
    const throwingModules = makeThrowingIndexArray<unknown>(['meetings', 'notes'], 1);
    const makeFakeResponse = (payload: unknown): Response =>
      ({ ok: true, status: 200, json: async () => payload }) as unknown as Response;

    const sparseClient = createClient('https://api.ludy.vn', null, async () =>
      makeFakeResponse({ uploads: 'direct', modules: sparseModules }),
    );
    await expect(sparseClient.config()).resolves.toEqual({ uploads: 'direct', modules: ['meetings', 'notes'] });

    const throwingClient = createClient('https://api.ludy.vn', null, async () =>
      makeFakeResponse({ uploads: 'direct', modules: throwingModules }),
    );
    await expect(throwingClient.config()).resolves.toEqual({ uploads: 'direct', modules: ['meetings'] });
  });

  it('guards createClient options against revoked Proxies and throwing getters', async () => {
    const { proxy: revokedOpts, revoke } = Proxy.revocable({}, {});
    revoke();

    const throwingOpts = withThrowingGetter(
      withThrowingGetter({ requestTimeoutMs: 5_000, uploadTimeoutMs: 10_000 }, 'requestTimeoutMs'),
      'uploadTimeoutMs',
    );

    const okFetch = vi.fn(async () => Response.json({ uploads: 'direct' }));
    const clientRevoked = createClient(
      'https://api.ludy.vn',
      'crx_tok',
      okFetch,
      revokedOpts as unknown as { requestTimeoutMs?: number },
    );
    const clientThrowing = createClient('https://api.ludy.vn', 'crx_tok', okFetch, throwingOpts);

    await expect(clientRevoked.config()).resolves.toEqual({ uploads: 'direct' });
    await expect(clientThrowing.config()).resolves.toEqual({ uploads: 'direct' });
    // Revoked Proxy inside options.signal must not throw during instanceof AbortSignal check.
    await expect(
      clientRevoked.config({ signal: revokedOpts as unknown as AbortSignal }),
    ).resolves.toEqual({ uploads: 'direct' });
    expect(okFetch).toHaveBeenCalledTimes(3);
  });

  it('guards failure() against throwing headers/status/json getters and invalid status numbers', async () => {
    const throwingHeadersResponse = {
      ok: false,
      status: 429,
      get headers() {
        throw new Error('headers getter exploded');
      },
      json: async () => ({ code: 'RATE_LIMITED', message: 'Slow down' }),
    } as unknown as Response;

    const client1 = createClient('https://api.ludy.vn', 'crx_tok', async () => throwingHeadersResponse);
    const err1 = await client1.me().catch((caught: unknown) => caught);
    expect(err1).toBeInstanceOf(LudyError);
    expect(err1).toMatchObject({
      code: 'RATE_LIMITED',
      status: 429,
      message: 'Slow down',
    });
    expect((err1 as LudyError).retryAfterMs).toBeUndefined();

    const throwingGetResponse = {
      ok: false,
      status: 503,
      headers: {
        get() {
          throw new Error('headers.get exploded');
        },
      },
      json: async () => ({ code: 'BUSY', message: 'Try later' }),
    } as unknown as Response;

    const client2 = createClient('https://api.ludy.vn', 'crx_tok', async () => throwingGetResponse);
    const err2 = await client2.me().catch((caught: unknown) => caught);
    expect(err2).toBeInstanceOf(LudyError);
    expect(err2).toMatchObject({
      code: 'BUSY',
      status: 503,
      message: 'Try later',
    });
    expect((err2 as LudyError).retryAfterMs).toBeUndefined();

    for (const badStatus of [Number.NaN, Number.POSITIVE_INFINITY, -1, 500.5, '500']) {
      const badStatusResponse = {
        ok: false,
        status: badStatus,
        headers: new Headers(),
        json: async () => ({}),
      } as unknown as Response;
      const clientBadStatus = createClient('https://api.ludy.vn', 'crx_tok', async () => badStatusResponse);
      await expect(clientBadStatus.me(), String(badStatus)).rejects.toMatchObject({
        code: 'HTTP_ERROR',
        status: 0,
        message: 'HTTP 0',
      });
    }

    const throwingStatusResponse = {
      ok: false,
      get status() {
        throw new Error('status getter exploded');
      },
      headers: new Headers(),
      json: async () => withThrowingGetter(withThrowingGetter({ code: 'X', message: 'Y' }, 'code'), 'message'),
    } as unknown as Response;

    const clientThrowingBody = createClient('https://api.ludy.vn', 'crx_tok', async () => throwingStatusResponse);
    await expect(clientThrowingBody.me()).rejects.toMatchObject({
      code: 'HTTP_ERROR',
      status: 0,
      message: 'HTTP 0',
    });

    const { proxy: revokedBody, revoke: revokeBody } = Proxy.revocable({}, {});
    revokeBody();
    const revokedJsonResponse = {
      ok: false,
      status: 502,
      headers: new Headers(),
      json: async () => revokedBody,
    } as unknown as Response;
    const clientRevokedBody = createClient('https://api.ludy.vn', 'crx_tok', async () => revokedJsonResponse);
    await expect(clientRevokedBody.me()).rejects.toMatchObject({
      code: 'HTTP_ERROR',
      status: 502,
      message: 'HTTP 502',
    });
  });

  it('fails closed on throwing getters in RPC response bodies (readUploaded, appendMeetingNote, extensionMeetingStatus)', async () => {
    const throwingUploadResp = {
      ok: true,
      status: 200,
      json: async () => withThrowingGetter({ fileId: MEETING_ID }, 'fileId'),
    } as unknown as Response;
    const uploadClient = createClient('https://api.ludy.vn', 'crx_tok', async () => throwingUploadResp);
    await expect(
      uploadClient.uploadMedia({
        meetingId: MEETING_ID,
        kind: 'audio',
        file: new File(['a'], 'a.webm', { type: 'audio/webm' }),
        lengthSeconds: 10,
        uploads: 'direct',
      }),
    ).rejects.toMatchObject({ code: 'BAD_RESPONSE', status: 502 });

    const throwingStatusResp = {
      ok: true,
      status: 200,
      json: async () => ({
        json: withThrowingGetter(
          {
            meetingId: MEETING_ID,
            status: 'ready',
            keepVideo: false,
            liveNotes: false,
            hasAudio: true,
            hasVideo: false,
          },
          'status',
        ),
      }),
    } as unknown as Response;
    const statusClient = createClient('https://api.ludy.vn', 'crx_tok', async () => throwingStatusResp);
    expect(await statusClient.extensionMeetingStatus(MEETING_ID)).toEqual({ state: 'unknown' });
  });
});

describe('api.ts strict Gregorian timestamp validation (#11573)', () => {
  const impossibleDates = [
    ['Feb 31', '2026-02-31T00:00:00Z'],
    ['Apr 31', '2026-04-31'],
    ['non-leap Feb 29 (2025)', '2025-02-29'],
    ['century non-leap Feb 29 (2100)', '2100-02-29T12:00:00Z'],
    ['Jun 31', '2026-06-31T10:00:00Z'],
    ['month 00', '2026-00-10T00:00:00Z'],
    ['month 13', '2026-13-01T00:00:00Z'],
    ['day 00', '2026-01-00T00:00:00Z'],
    ['year 0000', '0000-01-01T00:00:00Z'],
    ['hour 24', '2026-12-18T24:00:00Z'],
    ['minute 60', '2026-12-18T12:60:00Z'],
    ['second 60', '2026-12-18T12:00:60Z'],
    ['offset hour 24', '2026-12-18T12:00:00+24:00'],
    ['offset minute 60', '2026-12-18T12:00:00+07:60'],
    ['trailing ZWSP', '2026-12-18T12:00:00Z\u200B'],
    ['leading BOM', '\uFEFF2026-12-18T12:00:00Z'],
    ['embedded BiDi', '2026-12-18\u202ET12:00:00Z'],
    ['non-ISO text', 'not-a-date'],
  ] as const;

  it.each(impossibleDates)(
    'rejects invalid timestamp (%s: %s) in readExchangeCodeResponse, readMeResponse, and appendMeetingNote',
    async (_label, badTs) => {
      expect(() =>
        readExchangeCodeResponse({
          token: 'crx_tok',
          orgId: 'org-1',
          scopes: ['meetings'],
          expiresAt: badTs,
        }),
      ).toThrow(LudyError);

      expect(() =>
        readMeResponse({
          tokenId: 'tok-1',
          orgId: 'org-1',
          scopes: ['meetings'],
          expiresAt: badTs,
          features: {},
        }),
      ).toThrow(LudyError);

      const client = createClient('https://api.ludy.vn', 'crx_tok', async () =>
        Response.json({ json: { meetingId: MEETING_ID, saved: true, updatedAt: badTs } }),
      );
      await expect(client.appendMeetingNote({ meetingId: MEETING_ID, elapsedSeconds: 10 })).rejects.toMatchObject({
        code: 'BAD_RESPONSE',
        status: 502,
      });
    },
  );

  it('accepts valid Gregorian leap-year dates and ISO timestamps with offsets', async () => {
    const validTimestamps = [
      '2024-02-29T00:00:00Z',
      '2000-02-29T23:59:59.123Z',
      '2028-02-29',
      '2026-12-22T07:30:00+07:00',
    ];
    for (const ts of validTimestamps) {
      expect(
        readMeResponse({
          tokenId: 'tok-1',
          orgId: 'org-1',
          scopes: ['meetings'],
          expiresAt: ts,
          features: {},
        }).expiresAt,
      ).toBe(ts);

      const client = createClient('https://api.ludy.vn', 'crx_tok', async () =>
        Response.json({ json: { meetingId: MEETING_ID, saved: true, updatedAt: ts } }),
      );
      await expect(client.appendMeetingNote({ meetingId: MEETING_ID, elapsedSeconds: 5 })).resolves.toEqual({
        meetingId: MEETING_ID,
        saved: true,
        updatedAt: ts,
      });
    }
  });
});

describe('api.ts Unicode/NFC/combining-mark/ZWJ hygiene (#11573)', () => {
  it('handles non-string inputs and strips fillers, variation selectors, BiDi, tags, and lone surrogates in sanitizeLinkTargetName', () => {
    expect(sanitizeLinkTargetName(null as unknown as string)).toBe('');
    expect(sanitizeLinkTargetName(undefined as unknown as string)).toBe('');
    expect(sanitizeLinkTargetName(123 as unknown as string)).toBe('');
    expect(sanitizeLinkTargetName({} as unknown as string)).toBe('');

    const invisibleOnly =
      '\u200B\u200C\u200D\uFEFF\u034F\u115F\u1160\u2800\u3164\uFFA0\uFE00\uFE0F\u{E0100}\u{E01EF}\u{E0000}\u{E0020}\u{E007F}\u202E\ude00\ud83d';
    expect(sanitizeLinkTargetName(invisibleOnly)).toBe('');
    expect(sanitizeLinkTargetName('\ud83d')).toBe('');
    expect(sanitizeLinkTargetName('\ude00')).toBe('');

    // Strips embedded invisible chars and normalizes Vietnamese NFD to NFC.
    const dirtyVietnamese =
      '\u202EDu\u031b\u0323\u200B \u3164a\u0301n\uFE0F \u{E0100}\u{E0041}Ludy\u2800\ud83d';
    const cleaned = sanitizeLinkTargetName(dirtyVietnamese);
    expect(cleaned).toBe('Dự án Ludy');
    expect(cleaned).toBe(cleaned.normalize('NFC'));
    expect(cleaned.isWellFormed()).toBe(true);

    // Strips non-emoji ZWJ while keeping valid interior emoji ZWJ sequences intact.
    expect(sanitizeLinkTargetName('Alpha\u200DBeta')).toBe('AlphaBeta');
    expect(sanitizeLinkTargetName('Nhóm 👨‍👩‍👧')).toBe('Nhóm 👨‍👩‍👧');
  });

  it('truncates cleanly without splitting combining marks or emoji ZWJ sequences', () => {
    // 199 ASCII chars + 1 base char with 2 non-composing combining marks (3 code points, 1 grapheme).
    const combiningBoundary = `${'A'.repeat(199)}x\u0308\u0323`;
    expect(sanitizeLinkTargetName(combiningBoundary)).toBe('A'.repeat(199));

    // 198 ASCII chars + 5-code-point emoji ZWJ family cluster -> must not split ZWJ.
    const zwjBoundary = `${'A'.repeat(198)}👨‍👩‍👧`;
    expect(sanitizeLinkTargetName(zwjBoundary)).toBe('A'.repeat(198));

    // Drops link target rows whose names collapse to empty after stripping lone surrogates or fillers.
    const parsed = readLinkTargets({
      json: {
        projects: [
          { id: PROJECT_ID, name: '\u3164\u2800\uFE0F\ud83d\u{E0020}' },
        ],
        parties: [
          { id: PARTY_ID, name: 'Co\u0302ng\u200B ty\u3164 A' },
        ],
      },
    });
    expect(parsed).toEqual({
      projects: [],
      parties: [{ id: PARTY_ID, name: 'Công ty A' }],
    });
  });

  it('sanitizes failure() code/message for fillers, variation selectors, tags, lone surrogates, and NFC', async () => {
    const client = createClient('https://api.ludy.vn', 'crx_tok', async () =>
      Response.json(
        {
          code: 'RATE\u200B_LIMITED\uFE0F\u3164',
          message: 'Lo\u0302\u0303i\u202E \u{E0020}he\u0323\u0302\uFE0F tho\u0302\u0301ng\ud83d',
        },
        { status: 429 },
      ),
    );
    await expect(client.me()).rejects.toMatchObject({
      code: 'RATE_LIMITED',
      status: 429,
      message: 'Lỗi hệ thống',
    });

    const invisibleErrClient = createClient('https://api.ludy.vn', 'crx_tok', async () =>
      Response.json(
        {
          code: '\u3164\u2800\uFE0F',
          message: '\u115F\u1160\uFFA0\u{E0100}\u{E0020}\ud83d',
        },
        { status: 500 },
      ),
    );
    await expect(invisibleErrClient.me()).rejects.toMatchObject({
      code: 'HTTP_ERROR',
      status: 500,
      message: 'HTTP 500',
    });

    // Truncates 300-code-point error message without splitting combining marks.
    const combiningErrClient = createClient('https://api.ludy.vn', 'crx_tok', async () =>
      Response.json({ code: 'ERR', message: `${'B'.repeat(299)}x\u0308\u0323` }, { status: 400 }),
    );
    const err = await combiningErrClient.me().catch((caught: unknown) => caught);
    expect(err).toBeInstanceOf(LudyError);
    expect((err as LudyError).message).toBe('B'.repeat(299));
  });

  it('rejects invisible-only titles in assertNonEmptyTitle before any network call', async () => {
    const fetchImpl = vi.fn(async () => Response.json({ json: { meetingId: MEETING_ID } }));
    const client = createClient('https://api.ludy.vn', 'crx_tok', fetchImpl);
    const invalid = { code: 'INVALID_INPUT', status: 400 };

    const invisibleTitles = [
      '\u200B\u200C\u200D',
      '\u3164\u2800\u115F\u1160\uFFA0',
      '\uFE0F\u{E0100}\u{E0020}',
      '\u202E\u0000\u001F\ud83d',
    ];
    for (const badTitle of invisibleTitles) {
      await expect(
        client.createMeeting({
          title: badTitle,
          keepVideo: false,
          consentMethod: 'told_at_start',
          liveNotes: false,
        }),
      ).rejects.toMatchObject(invalid);
      await expect(client.clipNote({ title: badTitle })).rejects.toMatchObject(invalid);
      await expect(client.quickCaptureTodo({ title: badTitle })).rejects.toMatchObject(invalid);
    }
    expect(fetchImpl).not.toHaveBeenCalled();

    // Normalizes valid Vietnamese NFD title to NFC cleanly.
    const sentBodies: unknown[] = [];
    const okClient = createClient('https://api.ludy.vn', 'crx_tok', async (_url, init) => {
      sentBodies.push(JSON.parse(String(init?.body)));
      return Response.json({ json: { meetingId: MEETING_ID } });
    });
    await okClient.createMeeting({
      title: '  Ho\u0323p tua\u0302\u0300n ❤️  ',
      keepVideo: false,
      consentMethod: 'told_at_start',
      liveNotes: false,
    });
    expect((sentBodies[0] as { json: { title: string } }).json.title).toBe('Họp tuần ❤️');
  });

  it('rejects control/unsafe chars in tokenId/orgId/scopes and sanitizes orgName in readMeResponse', () => {
    const unsafeChars = ['\u0000', '\n', '\r', '\u200B', '\u202E', '\u3164', '\u2800', '\uFE0F', '\u{E0020}', '\ud83d'];
    for (const ch of unsafeChars) {
      const label = JSON.stringify(ch);
      expect(
        () =>
          readMeResponse({
            tokenId: `tok${ch}1`,
            orgId: 'org-1',
            scopes: ['meetings'],
            expiresAt: VALID_EXPIRES_AT,
            features: {},
          }),
        `me.tokenId:${label}`,
      ).toThrow(LudyError);

      expect(
        () =>
          readMeResponse({
            tokenId: 'tok-1',
            orgId: `org${ch}1`,
            scopes: ['meetings'],
            expiresAt: VALID_EXPIRES_AT,
            features: {},
          }),
        `me.orgId:${label}`,
      ).toThrow(LudyError);

      expect(
        () =>
          readMeResponse({
            tokenId: 'tok-1',
            orgId: 'org-1',
            scopes: [`meetings${ch}`],
            expiresAt: VALID_EXPIRES_AT,
            features: {},
          }),
        `me.scopes:${label}`,
      ).toThrow(LudyError);

      expect(
        () =>
          readExchangeCodeResponse({
            token: 'crx_tok',
            tokenId: `tok${ch}1`,
            orgId: 'org-1',
            scopes: ['meetings'],
            expiresAt: VALID_EXPIRES_AT,
          }),
        `exchange.tokenId:${label}`,
      ).toThrow(LudyError);

      expect(
        () =>
          readExchangeCodeResponse({
            token: 'crx_tok',
            orgId: `org${ch}1`,
            scopes: ['meetings'],
            expiresAt: VALID_EXPIRES_AT,
          }),
        `exchange.orgId:${label}`,
      ).toThrow(LudyError);
    }

    // PO-approved Option 2A: orgName is sanitized (NFC, stripped of controls/fillers/VS/BiDi/lone surrogates),
    // and collapses to null when invisible-only so popup falls back to orgSlug.
    const sanitizedMe = readMeResponse({
      tokenId: 'tok-1',
      orgId: 'org-1',
      orgName: '  Co\u0302ng\u0000 ty\u202E \u3164Ludy\uFE0F\ud83d  ',
      scopes: ['meetings'],
      expiresAt: VALID_EXPIRES_AT,
      features: { meetings: true },
    });
    expect(sanitizedMe.orgName).toBe('Công ty Ludy');

    const invisibleOrgNameMe = readMeResponse({
      tokenId: 'tok-1',
      orgId: 'org-1',
      orgName: '\u200B\u3164\u2800\uFE0F\u202E\ud83d',
      scopes: ['meetings'],
      expiresAt: VALID_EXPIRES_AT,
      features: {},
    });
    expect(invisibleOrgNameMe.orgName).toBeNull();
  });
});

describe('api.ts grant URL and Retry-After bounds (#11573)', () => {
  it('returns undefined safely from parseRetryAfterMs on non-strings, oversized headers, and control-injected dates', () => {
    expect(parseRetryAfterMs(undefined as unknown as string)).toBeUndefined();
    expect(parseRetryAfterMs(123 as unknown as string)).toBeUndefined();
    expect(parseRetryAfterMs({} as unknown as string)).toBeUndefined();
    expect(parseRetryAfterMs([] as unknown as string)).toBeUndefined();
    expect(parseRetryAfterMs('5'.repeat(129))).toBeUndefined();
    expect(parseRetryAfterMs('5\r\n')).toBeUndefined();
    expect(parseRetryAfterMs('\uFEFF5')).toBeUndefined();
    expect(parseRetryAfterMs(`${' '.repeat(120)}Fri, 18 Dec 2026 18:00:07 GMT`)).toBeUndefined();
    expect(
      parseRetryAfterMs('Fri, 18 Dec 2026 18:00:07 GMT\r\nX-Injected: 1', Date.parse('Fri, 18 Dec 2026 18:00:00 GMT')),
    ).toBeUndefined();
    expect(
      parseRetryAfterMs('Fri, 18 Dec 2026 18:00:07\u200B GMT', Date.parse('Fri, 18 Dec 2026 18:00:00 GMT')),
    ).toBeUndefined();
  });

  it('rejects non-strings and ASCII control/CR/LF/TAB/invisible-injected URLs in assertGrantUrl and readUploadGrant', () => {
    const badUrls: Array<[string, unknown]> = [
      ['null', null],
      ['undefined', undefined],
      ['number', 42],
      ['object', {}],
      ['LF in path', 'https://bucket.example/stage\ninjected'],
      ['CR in path', 'https://bucket.example/stage\rinjected'],
      ['CRLF in host', 'https://bucket\r\n.example/stage'],
      ['TAB in host', 'https://bucket\t.example/stage'],
      ['NUL byte', 'https://bucket.example/stage\u0000'],
      ['DEL byte', 'https://bucket.example/stage\u007f'],
      ['leading space', ' https://bucket.example/stage'],
      ['trailing space', 'https://bucket.example/stage '],
      ['BiDi override', 'https://bucket.example/\u202Estage'],
      ['lone surrogate', 'https://bucket.example/\ud83d'],
    ];

    for (const [label, badUrl] of badUrls) {
      expect(() => assertGrantUrl(badUrl as string, 'https://api.ludy.vn'), `value:${label}`).toThrow(/Refused/);
      expect(() => assertGrantUrl('https://bucket.example/stage', badUrl as string), `address:${label}`).toThrow(
        /Refused/,
      );
      expect(
        () =>
          readUploadGrant({
            uploadId: 'u-1',
            url: badUrl,
            fields: { key: 'k' },
          }),
        `readUploadGrant:${label}`,
      ).toThrow(LudyError);
    }
  });
});
