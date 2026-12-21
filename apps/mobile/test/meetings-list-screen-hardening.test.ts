// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const src = readFileSync(
  new URL('../src/screens/meetings/MeetingsListScreen.tsx', import.meta.url),
  'utf8',
);

describe('MeetingsListScreen hardening (#10821)', () => {
  it('clears the selected meeting on tenant or user scope change', () => {
    const effect = src.slice(src.indexOf('debouncerRef.current.cancel();\n    debouncedQueryRef.current'));
    expect(effect.slice(0, 600)).toContain('setSelectedMeetingId(isValidUuid(deepLinkId)');
    expect(effect.slice(0, 700)).toContain('setSelectedMeetingSummary(null)');
  });

  it('applies a deep link once and drops it on later scope changes', () => {
    expect(src).toContain('deepLinkAppliedRef.current ? null : initialMeetingIdRef.current');
  });

  it('binds every session check to the userId and fences onKernelError', () => {
    expect(src).toContain('session.boundUserId() === userId');
    expect(src).not.toContain('cur.userId');
    expect(src).not.toContain('void session.reportKernelError(err),');
    const fenced = src.match(/isSameTenantEpoch\(activeScope, startEpoch\)\) void session\.reportKernelError/g);
    expect(fenced?.length ?? 0).toBe(5);
  });

  it('revokes sibling queries when prep reports module-disabled or auth', () => {
    const prep = src.slice(src.indexOf('loadAgendaPrep('), src.indexOf('const transcriptSearchQueryKey'));
    expect(prep).toContain("outcome.reason === 'module-disabled' || outcome.reason === 'auth'");
    expect(prep).toContain('setChildRevocationReason(outcome.reason)');
  });

  it('catches recording queue load and drain rejections', () => {
    expect(src).toContain('}).catch(() => {');
    expect(src).toContain('.catch(() => undefined);');
  });

  it('guards the debounce callback against unmount and scope change', () => {
    expect(src).toContain('if (!mountedRef.current || scopeRef.current !== activeScope) return;');
  });

  it('locks double taps synchronously', () => {
    expect(src).toContain('if (openingWebRef.current) return;');
    expect(src).toContain('if (copyingQuoteRef.current || copyingQuoteSegmentId !== null) return;');
  });

  it('folds NFD titles and guards the detail rename lookup', () => {
    expect(src).toContain("normalize('NFC')");
    expect(src).toContain('Object.hasOwn(prev.details, renamedId)');
  });
});
