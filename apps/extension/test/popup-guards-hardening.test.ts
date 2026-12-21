// SPDX-License-Identifier: AGPL-3.0-only
// Hardening tests for apps/extension/src/popup-guards.ts (#11220):
// activeTab baseline race, own-property permission checks, fail-closed account scope validation,
// percent-encoded/restricted tabCapture URLs, sanitized/bounded error classification,
// and isolated timer cleanup / notice-copy callbacks.
import { describe, expect, it } from 'vitest';
import {
  classifyTabCaptureError,
  createActiveTabTracker,
  createPopupConcurrency,
  isUnsupportedTabCaptureUrl,
  sameActiveAccountScope,
  type ActiveAccountScope,
} from '../src/popup-guards.ts';

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('createActiveTabTracker baseline race & own-property checks (#11220)', () => {
  it('records activatedForPopup when onPermissionsRemoved observes stillHeld === true while baseline is null', async () => {
    // 1. Intervening onPermissionsRemoved(true) during pending captureBaseline must not strand activatedForPopup at null.
    {
      const tracker = createActiveTabTracker();
      const baselineGate = deferred<boolean>();
      const baseline = tracker.captureBaseline({ contains: () => baselineGate.promise });

      await tracker.onPermissionsRemoved(['activeTab'], { contains: async () => true });

      // Even if the superseded baseline resolves afterwards, enabling meetings or Web Clipper must not falsely require reopen.
      baselineGate.resolve(false);
      await baseline;

      tracker.onMeetingsEnabled(true);
      expect(tracker.isJustGranted()).toBe(false);
      expect(tracker.onWebClipperToggled(true, true)).toBe(false);
      expect(tracker.isJustGranted()).toBe(false);
    }

    // 2. Direct onPermissionsRemoved(true) before any captureBaseline call also avoids stranding activatedForPopup at null.
    {
      const tracker = createActiveTabTracker();
      await tracker.onPermissionsRemoved(['activeTab'], { contains: async () => true });

      expect(tracker.onWebClipperToggled(true, true)).toBe(false);
      expect(tracker.isJustGranted()).toBe(false);
    }

    // 3. Subsequent captureBaseline() after provisional onPermissionsRemoved(true) still re-queries and honors false.
    {
      const tracker = createActiveTabTracker();
      await tracker.onPermissionsRemoved(['activeTab'], { contains: async () => true });
      await tracker.captureBaseline({ contains: async () => false });

      expect(tracker.onWebClipperToggled(true, true)).toBe(true);
      expect(tracker.isJustGranted()).toBe(true);
    }

    // 4. Mid-popup grant (activatedForPopup === false) is never overwritten to true by later onPermissionsRemoved(true).
    {
      const tracker = createActiveTabTracker();
      await tracker.captureBaseline({ contains: async () => false });
      tracker.onMeetingsEnabled(true);
      expect(tracker.isJustGranted()).toBe(true);

      await tracker.onPermissionsRemoved(['activeTab'], { contains: async () => true });
      expect(tracker.isJustGranted()).toBe(true);
      expect(tracker.onWebClipperToggled(true, true)).toBe(true);
    }
  });

  it('uses Object.hasOwn for permissions in mayRemoveActiveTab so inherited permissions fail closed', async () => {
    const tracker = createActiveTabTracker();
    await tracker.captureBaseline({ contains: async () => true });

    // Inherited permissions: ['scripting'] on prototype must NOT bypass revocation check.
    const protoWithUnrelated = { permissions: ['scripting'] };
    const inheritedPayload = Object.create(protoWithUnrelated) as { permissions?: readonly string[] };
    let containsCalls = 0;

    await tracker.onPermissionsRemoved(inheritedPayload, {
      contains: async () => {
        containsCalls += 1;
        return false;
      },
    });

    expect(containsCalls).toBe(1);
    expect(tracker.onWebClipperToggled(true, true)).toBe(true);
    expect(tracker.isJustGranted()).toBe(true);

    // Null-prototype object with own permissions: ['scripting'] still skips contains() accurately.
    const tracker2 = createActiveTabTracker();
    await tracker2.captureBaseline({ contains: async () => true });
    const nullProtoUnrelated = Object.assign(Object.create(null) as Record<string, unknown>, {
      permissions: ['scripting'],
    });
    let skippedCalls = 0;

    await tracker2.onPermissionsRemoved(nullProtoUnrelated as never, {
      contains: async () => {
        skippedCalls += 1;
        return false;
      },
    });

    expect(skippedCalls).toBe(0);
    expect(tracker2.onWebClipperToggled(true, true)).toBe(false);

    // Throwing own getter on permissions fails closed and forces contains() check.
    const throwingPayload = Object.defineProperty({}, 'permissions', {
      enumerable: true,
      get() {
        throw new Error('hostile permissions getter');
      },
    });
    let getterFallbackCalls = 0;
    await tracker2.onPermissionsRemoved(throwingPayload as never, {
      contains: async () => {
        getterFallbackCalls += 1;
        return false;
      },
    });
    expect(getterFallbackCalls).toBe(1);
    expect(tracker2.onWebClipperToggled(true, true)).toBe(true);
  });
});

describe('sameActiveAccountScope fail-closed hardening (#11220)', () => {
  const validScope: ActiveAccountScope = {
    appAddress: 'https://app.ludy.vn',
    apiAddress: 'https://api.ludy.vn',
    orgId: 'org-1',
    tokenId: 'tok-1',
  };

  it('fails closed on non-objects, arrays, and undefined pairs', () => {
    expect(sameActiveAccountScope(null, null)).toBe(true);
    expect(sameActiveAccountScope(undefined as never, undefined as never)).toBe(false);
    expect(sameActiveAccountScope(null, undefined as never)).toBe(false);
    expect(sameActiveAccountScope('scope' as never, 'scope' as never)).toBe(false);
    expect(sameActiveAccountScope(42 as never, 42 as never)).toBe(false);
    expect(sameActiveAccountScope(true as never, true as never)).toBe(false);
    expect(sameActiveAccountScope([] as never, [] as never)).toBe(false);
    expect(sameActiveAccountScope((() => undefined) as never, (() => undefined) as never)).toBe(false);
  });

  it('fails closed on throwing getters and hostile proxies without throwing', () => {
    const throwingApp = {
      get appAddress(): string {
        throw new Error('boom');
      },
      apiAddress: 'https://api.ludy.vn',
      orgId: 'org-1',
      tokenId: 'tok-1',
    };
    const throwingProxy = new Proxy(validScope, {
      getOwnPropertyDescriptor() {
        throw new Error('proxy trap boom');
      },
    });

    expect(sameActiveAccountScope(throwingApp, validScope)).toBe(false);
    expect(sameActiveAccountScope(throwingApp, throwingApp)).toBe(false);
    expect(sameActiveAccountScope(throwingProxy, validScope)).toBe(false);
    expect(sameActiveAccountScope(throwingProxy, throwingProxy)).toBe(false);
  });

  it('fails closed on missing or prototype-inherited properties', () => {
    const inherited = Object.create(validScope) as ActiveAccountScope;
    const partial = { appAddress: validScope.appAddress, apiAddress: validScope.apiAddress } as ActiveAccountScope;
    const missingTokenId = {
      appAddress: validScope.appAddress,
      apiAddress: validScope.apiAddress,
      orgId: validScope.orgId,
    } as ActiveAccountScope;

    expect(sameActiveAccountScope(inherited, validScope)).toBe(false);
    expect(sameActiveAccountScope(inherited, inherited)).toBe(false);
    expect(sameActiveAccountScope(partial, partial)).toBe(false);
    expect(sameActiveAccountScope(missingTokenId, missingTokenId)).toBe(false);

    // Null-prototype object with all four valid own properties matches cleanly.
    const nullProtoValid = Object.assign(Object.create(null) as Record<string, unknown>, validScope) as ActiveAccountScope;
    expect(sameActiveAccountScope(nullProtoValid, validScope)).toBe(true);
  });

  it('fails closed on blank or whitespace-only appAddress, apiAddress, orgId, or tokenId', () => {
    const blankCases: ActiveAccountScope[] = [
      { ...validScope, appAddress: '' },
      { ...validScope, appAddress: '   \t\n  ' },
      { ...validScope, apiAddress: '' },
      { ...validScope, apiAddress: '   ' },
      { ...validScope, orgId: '' },
      { ...validScope, orgId: '  ' },
      { ...validScope, tokenId: '' },
      { ...validScope, tokenId: ' \t ' },
      { ...validScope, appAddress: 123 as never },
      { ...validScope, apiAddress: null as never },
      { ...validScope, orgId: undefined as never },
      { ...validScope, tokenId: undefined as never },
    ];

    for (const bad of blankCases) {
      expect(sameActiveAccountScope(bad, bad)).toBe(false);
      expect(sameActiveAccountScope(bad, validScope)).toBe(false);
      expect(sameActiveAccountScope(validScope, bad)).toBe(false);
    }

    const signedOut: ActiveAccountScope = {
      appAddress: 'https://app.ludy.vn',
      apiAddress: 'https://api.ludy.vn',
      orgId: null,
      tokenId: null,
    };
    expect(sameActiveAccountScope(signedOut, { ...signedOut })).toBe(true);
  });
});

describe('isUnsupportedTabCaptureUrl & classifyTabCaptureError hardening (#11220)', () => {
  it('detects percent-encoded store paths, malformed percent sequences, and newly added restricted schemes', () => {
    const restrictedUrls = [
      'chrome-native://newtab/',
      'edge-untrusted://media-app/',
      'brave-extension://abcdefghijklmnop/popup.html',
      'vivaldi-extension://abcdefghijklmnop/popup.html',
      'data:text/html,<h1>hello</h1>',
      '  DATA:text/plain,hello  ',
      'javascript:void(0)',
      'blob:https://meet.google.com/550e8400-e29b-41d4-a716-446655440000',
      'https://chrome.google.com/%77ebstore',
      'https://chrome.google.com/%77ebstore/detail/ludy/abcdef',
      'https://chrome.google.com/%57%45%42%53%54%4f%52%45/detail/ludy',
      'https://chrome.google.com/webstore%2fdetail/ludy/abcdef',
      'https://chrome.google.com/%77ebstore/%ZZ',
      'https://chrome.google.com/%77ebstore%2F%FF',
      'https://chrome.google.com//webstore/detail/ludy',
      'https://microsoftedge.microsoft.com/%61ddons',
      'https://microsoftedge.microsoft.com/%61ddons/detail/ludy',
      'https://microsoftedge.microsoft.com/addons%2Fdetail/ludy',
      'https://microsoftedge.microsoft.com/%61ddons/%E0%A4%A',
    ];

    for (const url of restrictedUrls) {
      expect(isUnsupportedTabCaptureUrl(url), url).toBe(true);
    }

    const allowedUrls = [
      'https://chrome.google.com/%77ebstore-docs',
      'https://microsoftedge.microsoft.com/%61ddons-help',
      'https://meet.google.com/abc-defg-hij',
      'https://example.com/%ZZ',
    ];

    for (const url of allowedUrls) {
      expect(isUnsupportedTabCaptureUrl(url), url).toBe(false);
    }
  });

  it('matches newly added restricted schemes in browser error messages without false positives', () => {
    for (const msg of [
      'Cannot access a chrome-native:// URL',
      'Cannot capture edge-untrusted://media-app',
      'Cannot access brave-extension://abc/popup.html',
      'Cannot access vivaldi-extension://abc/popup.html',
      'Cannot capture a data:text/html page',
      'Cannot access javascript:void(0)',
      'Cannot capture blob:https://meet.google.com/123',
    ]) {
      expect(classifyTabCaptureError(new Error(msg)), msg).toBe('tabUnsupported');
    }

    // Word boundary and colon prevent false positives on words ending in "data".
    expect(classifyTabCaptureError(new Error('Cannot capture metadata: unknown failure'))).toBe('device');
    expect(classifyTabCaptureError(new Error('Cannot capture audio data from tab'))).toBe('device');
  });

  it('sanitizes whitespace padding, zero-width/BiDi/control chars, lone surrogates, and NFD errors before bounding to 512 chars', () => {
    // 1. Leading whitespace padding beyond 512 chars no longer hides the real error.
    const whitespacePadded = `${' \t\r\n'.repeat(250)}Cannot capture a tab with an active stream.`;
    expect(classifyTabCaptureError(new Error(whitespacePadded), 'https://meet.google.com/abc')).toBe('tabActiveStream');

    // 2. Leading zero-width / BiDi / control padding beyond 512 chars is stripped before bounding.
    const invisiblePadded = `${'\u200B\u202E\u0000\uFEFF'.repeat(200)}Extension has not been invoked for the current page.`;
    expect(classifyTabCaptureError(new Error(invisiblePadded), 'https://meet.google.com/abc')).toBe('reopenRequired');

    // 3. Inline zero-width, BiDi, C0/C1 controls, and lone surrogates injected inside keywords are stripped.
    const zeroWidthInjected = 'Can\u200Bnot cap\u202Eture a \uD800tab with an \u0007active \u2066stream\uDC00.';
    expect(classifyTabCaptureError(new Error(zeroWidthInjected), 'https://meet.google.com/abc')).toBe(
      'tabActiveStream',
    );

    // 4. Line breaks and tabs become spaces rather than gluing words together.
    expect(classifyTabCaptureError(new Error('Chrome\npages\tcannot\r\nbe\u2028captured.'))).toBe('tabUnsupported');

    // 5. NFD decomposed characters normalize cleanly without breaking classification.
    const nfdError = 'Cafe\u0301: Chrome pages cannot be captured.'.normalize('NFD');
    expect(classifyTabCaptureError(new Error(nfdError))).toBe('tabUnsupported');

    // 6. Visible prefix longer than 512 cleaned chars is still bounded to 512 chars.
    const visibleOverflow = `${'x'.repeat(600)} Cannot capture a tab with an active stream.`;
    expect(classifyTabCaptureError(new Error(visibleOverflow), 'https://meet.google.com/abc')).toBe('device');

    // 7. Huge padding beyond the raw scan bound stays bounded and never hangs.
    const hugePadding = `${' '.repeat(10_000)}Cannot capture a tab with an active stream.`;
    expect(classifyTabCaptureError(new Error(hugePadding), 'https://meet.google.com/abc')).toBe('device');
  });
});

describe('createPopupConcurrency callback & cleanup isolation (#11220)', () => {
  it('isolates clearActiveTimers errors on render entry and never masks commit or onMount errors', async () => {
    const guards = createPopupConcurrency();
    let entryThrows = true;
    const events: string[] = [];

    const flakyClear = () => {
      if (entryThrows) throw new Error('clear-entry-boom');
      throw new Error('clear-catch-boom');
    };

    // 1. Entry clearActiveTimers error does not abort render startup.
    const ok = await guards.runRender(flakyClear, async (pass) => {
      pass.onMount.push(() => events.push('mounted'));
      return () => events.push('committed');
    });
    expect(ok).toBe(true);
    expect(events).toEqual(['committed', 'mounted']);

    // 2. Catch-path clearActiveTimers error never masks the original commit() error.
    entryThrows = false;
    await expect(
      guards.runRender(flakyClear, async () => () => {
        throw new Error('original-commit-error');
      }),
    ).rejects.toThrow('original-commit-error');

    // 3. Catch-path clearActiveTimers error never masks the original onMount() error.
    await expect(
      guards.runRender(flakyClear, async (pass) => {
        pass.onMount.push(() => {
          throw new Error('original-mount-error');
        });
        return () => undefined;
      }),
    ).rejects.toThrow('original-mount-error');
  });

  it('rejects non-function commit return values without bumping commitSeq or throwing', async () => {
    const guards = createPopupConcurrency();
    await guards.runRender(
      () => undefined,
      async () => () => undefined,
    );

    const copyGate = deferred<void>();
    const applied: boolean[] = [];

    // Start a render whose build() returns a truthy non-function value.
    const buildGate = deferred<void>();
    const badRender = guards.runRender(
      () => undefined,
      async () => {
        await buildGate.promise;
        return { notAFunction: true } as unknown as () => void;
      },
    );

    // Start a notice copy while the bad render is in flight.
    const pendingCopy = guards.runNoticeCopy(
      () => copyGate.promise,
      (copied) => applied.push(copied),
    );

    buildGate.resolve();
    expect(await badRender).toBe(false);

    // Because badRender did not commit, commitSeq stayed intact and pendingCopy still completes cleanly.
    copyGate.resolve();
    expect(await pendingCopy).toBe(true);
    expect(applied).toEqual([true]);
  });

  it('isolates throwing or non-function onResult callbacks in runNoticeCopy without breaking subsequent copies', async () => {
    const guards = createPopupConcurrency();

    const threwResult = await guards.runNoticeCopy(
      async () => undefined,
      () => {
        throw new Error('dom-detached-boom');
      },
    );
    expect(threwResult).toBe(false);

    const nonFnResult = await guards.runNoticeCopy(async () => undefined, null as never);
    expect(nonFnResult).toBe(false);

    // Subsequent valid copy succeeds cleanly.
    const applied: boolean[] = [];
    const ok = await guards.runNoticeCopy(
      async () => undefined,
      (copied) => applied.push(copied),
    );
    expect(ok).toBe(true);
    expect(applied).toEqual([true]);
  });
});
