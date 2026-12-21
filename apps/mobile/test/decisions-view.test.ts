// SPDX-License-Identifier: AGPL-3.0-only
// Hardening tests for the mobile Decision Register sub-tab (#11008): fail-closed user binding,
// fenced onKernelError, revocation wipe, offline Retry, tap and pagination locks, Unicode/BiDi
// display hygiene, safe heldAt formatting, code-point search cap and live-region accessibility.

import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import {
  capDecisionSearchInput,
  decisionRowKey,
  formatDecisionHeldAt,
  isRevokedDecisionsReason,
  isSameDecisionsTenant,
  sanitizeDecisionDisplayText,
} from '../src/screens/meetings/DecisionsView.tsx';

vi.mock('react-native', () => ({
  ActivityIndicator: () => null,
  FlatList: () => null,
  Pressable: () => null,
  RefreshControl: () => null,
  Text: () => null,
  TextInput: () => null,
  View: () => null,
}));

vi.mock('../src/runtime.ts', () => ({
  clientFor: () => ({}),
  meetingsCache: { epoch: () => 0, clearScope: async () => undefined },
  session: {
    state: () => ({ status: 'signed-out' }),
    boundUserId: () => null,
    reportKernelError: async () => undefined,
  },
  t: (key: string) => key,
}));

vi.mock('../src/ui/parts.tsx', () => ({
  Badge: () => null,
  Banner: () => null,
  Body: () => null,
  ChoiceChip: () => null,
  SecondaryButton: () => null,
  SectionHeading: () => null,
}));

vi.mock('../src/ui/theme.ts', () => ({
  styles: {},
  usePalette: () => ({}),
}));

vi.mock('../src/screens/meetings/actions.ts', () => ({
  loadDecisionRegister: async () => ({ ok: false, reason: 'offline' }),
}));


const src = readFileSync(
  new URL('../src/screens/meetings/DecisionsView.tsx', import.meta.url),
  'utf8',
);

const USER = '00000000-0000-4000-8000-000000000001';
const OTHER = '00000000-0000-4000-8000-000000000002';

function tenant(overrides: Partial<Parameters<typeof isSameDecisionsTenant>[0]> = {}) {
  return isSameDecisionsTenant({
    epochNow: 3,
    startEpoch: 3,
    state: { status: 'active', readOnly: false, serverUrl: 'https://s', orgSlug: 'acme' },
    boundUserId: USER,
    serverUrl: 'https://s',
    orgSlug: 'acme',
    userId: USER,
    ...overrides,
  });
}

describe('isSameDecisionsTenant (fail-closed user binding)', () => {
  it('matches only the same epoch, active writable session, server, org and bound user', () => {
    expect(tenant()).toBe(true);
  });

  it('fails closed on a missing user id or an unbound session', () => {
    expect(tenant({ userId: null })).toBe(false);
    expect(tenant({ userId: '' })).toBe(false);
    expect(tenant({ boundUserId: null })).toBe(false);
    expect(tenant({ boundUserId: null, userId: null })).toBe(false);
  });

  it('rejects another user, org, server, epoch, read-only or signed-out session', () => {
    expect(tenant({ boundUserId: OTHER })).toBe(false);
    expect(tenant({ orgSlug: 'other' })).toBe(false);
    expect(tenant({ serverUrl: 'https://other' })).toBe(false);
    expect(tenant({ epochNow: 4 })).toBe(false);
    expect(
      tenant({ state: { status: 'active', readOnly: true, serverUrl: 'https://s', orgSlug: 'acme' } }),
    ).toBe(false);
    expect(tenant({ state: { status: 'signed-out' } })).toBe(false);
  });
});

describe('isRevokedDecisionsReason', () => {
  it('treats auth and module-disabled as revocation only', () => {
    expect(isRevokedDecisionsReason('auth')).toBe(true);
    expect(isRevokedDecisionsReason('module-disabled')).toBe(true);
    expect(isRevokedDecisionsReason('offline')).toBe(false);
    expect(isRevokedDecisionsReason('rate-limited')).toBe(false);
    expect(isRevokedDecisionsReason(null)).toBe(false);
    expect(isRevokedDecisionsReason(undefined)).toBe(false);
  });
});

describe('sanitizeDecisionDisplayText', () => {
  it('strips BiDi embeddings, overrides and isolates', () => {
    const spoof = `Pay ${String.fromCharCode(0x202e)}gnp.exe${String.fromCharCode(0x202c)} now`;
    expect(sanitizeDecisionDisplayText(spoof)).toBe('Pay gnp.exe now');
    const isolates = [0x2066, 0x2067, 0x2068, 0x2069, 0x202a, 0x202b, 0x202d]
      .map((c) => String.fromCharCode(c))
      .join('');
    expect(sanitizeDecisionDisplayText(`a${isolates}b`)).toBe('ab');
  });

  it('drops C0/C1 controls and turns tabs and line breaks into single spaces', () => {
    const value = `A${String.fromCharCode(0)}B${String.fromCharCode(0x85)}C\tD\r\nE${String.fromCharCode(0x7f)}`;
    expect(sanitizeDecisionDisplayText(value)).toBe('ABC D E');
  });

  it('drops lone surrogates and keeps valid pairs', () => {
    const lone = `x${String.fromCharCode(0xd83d)}y${String.fromCharCode(0xde00)}z`;
    expect(sanitizeDecisionDisplayText(lone)).toBe('xyz');
    expect(sanitizeDecisionDisplayText('ok \u{1F600}')).toBe('ok \u{1F600}');
  });

  it('normalizes to NFC and handles non-strings', () => {
    const nfd = 'Quye\u0302\u0301t ddi\u0323nh';
    expect(sanitizeDecisionDisplayText(nfd)).toBe(nfd.normalize('NFC'));
    expect(sanitizeDecisionDisplayText(null)).toBe('');
    expect(sanitizeDecisionDisplayText(42)).toBe('');
  });
});

describe('formatDecisionHeldAt', () => {
  it('formats valid ISO dates', () => {
    expect(formatDecisionHeldAt('2026-12-01', 'vi')).toBe('01/12/2026');
    expect(formatDecisionHeldAt('2026-12-01', 'en')).toBe('2026-12-01');
    expect(formatDecisionHeldAt('2026-12-01T03:00:00Z', 'vi')).not.toBe('');
  });

  it('never shows Invalid Date or the raw value for bad input', () => {
    for (const bad of ['', '   ', 'not a date', '2026-13-45', 'Invalid Date', null, undefined, 5]) {
      const out = formatDecisionHeldAt(bad, 'vi');
      expect(out).toBe('');
    }
  });
});

describe('capDecisionSearchInput', () => {
  it('caps by code points without splitting a surrogate pair', () => {
    const emoji = '\u{1F600}';
    const capped = capDecisionSearchInput(emoji.repeat(5), 3);
    expect(Array.from(capped)).toHaveLength(3);
    expect(capped).toBe(emoji.repeat(3));
    expect(capDecisionSearchInput('abc', 3)).toBe('abc');
    expect(capDecisionSearchInput('', 3)).toBe('');
  });

  it('keeps a value whose code points fit even when code units exceed the cap', () => {
    const emoji = '\u{1F600}';
    expect(capDecisionSearchInput(emoji.repeat(3), 4)).toBe(emoji.repeat(3));
  });
});

describe('decisionRowKey', () => {
  it('is stable per meeting and position', () => {
    const row = { meetingId: 'm1', position: 2 } as Parameters<typeof decisionRowKey>[0];
    expect(decisionRowKey(row)).toBe('m1:2');
  });
});

describe('DecisionsView source invariants (#11008)', () => {
  it('fences onKernelError behind abort and tenant checks', () => {
    expect(src).not.toContain('onKernelError: (err) => void session.reportKernelError(err)');
    expect(src).toContain('if (!signal.aborted && isSameTenantSessionEpoch(startEpoch)) {');
  });

  it('gates the query on a bound user id and keys it by role', () => {
    expect(src).toContain('enabled: canView && !isReadOnly && isActiveTab && Boolean(userId)');
    expect(src).toMatch(/userId \?\? '',\n\s+role,\n\s+debouncedQuery,/);
    expect(src).toContain('refetchOnWindowFocus: false');
  });

  it('blanks rows and wipes search state on revocation or lost view access', () => {
    expect(src).toContain(
      'const hideData = isRevoked || !canView || effectiveOffline || fatalError || isStaleSessionError;',
    );
    expect(src).toContain('data={hideData ? [] : rows}');
    expect(src).toContain('if (isRevoked || !canView) {\n      resetLocalFilters();');
    expect(src).toContain('err.scope === scopeRef.current');
  });

  it('never shows a red banner for a stale-session cancellation', () => {
    expect(src).toContain('const visibleError = Boolean(queryError) && !isStaleSessionError;');
    expect(src).toContain('staleSession: true');
  });

  it('offers Retry on a transient offline error and locks refresh, paging and opening', () => {
    expect(src).toContain("const showOfflineRetry = !isReadOnly && errorReason === 'offline';");
    expect(src).toContain('if (!canView || isReadOnly || refreshLockRef.current) return;');
    expect(src).toContain('if (pageLockRef.current || isFetchingNextPage || !hasNextPage) return;');
    expect(src).toContain('if (!id || !isActiveTabRef.current || openLockRef.current) return;');
  });

  it('keeps a stable header, key extractor and accessible notices', () => {
    expect(src).toContain('ListHeaderComponent={listHeader}');
    expect(src).toContain('keyExtractor={decisionRowKey}');
    expect(src).toContain('minHeight: 44');
    expect(src).toContain('minHeight: 48');
    expect(src).toContain('accessibilityHint={t(\'meetings.decisions.searchPlaceholder\')}');
    expect(src.match(/accessibilityRole="alert" accessibilityLiveRegion="polite"/g)?.length ?? 0)
      .toBeGreaterThanOrEqual(5);
    expect(src).toContain('accessibilityRole="header"');
  });

  it('sanitizes row text, titles and chip labels', () => {
    expect(src).toContain('sanitizeDecisionDisplayText(row.text)');
    expect(src).toContain('sanitizeDecisionDisplayText(row.meetingTitle)');
    expect(src).toContain('sanitizeDecisionDisplayText(o.title)');
    expect(src).toContain('const capped = capDecisionSearchInput(next);');
  });

  it('keeps file hygiene', () => {
    expect(src.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
    expect(src).not.toMatch(/[\u2013\u2014]/);
    expect(src).not.toMatch(/\bconsole\.(log|info|debug|warn|error|trace)\b/);
    expect(src).not.toMatch(/\bHỏi\s+(?:Ly|Uy|Dy|My|Ty)\b/);
  });
});
