// SPDX-License-Identifier: AGPL-3.0-only
// Static regression tests for SpeakingStyleCard hardening (#10335): strict user binding, session/epoch
// wipe, synchronous copy/share lock with throw recovery, single-fire callbacks, stale-session banner
// suppression, retry lock, and mobile guardrail markers.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(import.meta.dirname, '..');
const src = readFileSync(join(ROOT, 'src/screens/meetings/SpeakingStyleCard.tsx'), 'utf8');

describe('SpeakingStyleCard hardening (#10335)', () => {
  it('requires a non-null bound user equal to userId', () => {
    expect(src).toContain('userId !== null &&\n      bound === userId');
    expect(src).not.toContain('bound === null ||');
  });

  it('wipes state on session or cache epoch change and fails closed on render', () => {
    expect(src).toContain('session.subscribe(');
    expect(src).toContain('observedEpoch');
    expect(src).toContain('shareSeqRef.current += 1');
    expect(src).toContain('if (!eligible || accessRevoked || !sessionMatches) return null;');
  });

  it('locks copy and share synchronously and recovers from thrown platform errors', () => {
    expect(src).toContain('shareActingRef');
    expect(src).toContain('if (shareActingRef.current) return;');
    expect(src).toContain('} catch {');
    expect(src).toContain('} finally {');
    expect(src.match(/disabled=\{shareActing\}/g)?.length).toBe(2);
    expect(src).toContain('meetingsCache.epoch() === startEpoch');
  });

  it('fires revocation and not-found callbacks only from the effect', () => {
    expect(src.match(/onScopeRevokedRef\.current\(\)/g)?.length).toBe(1);
    expect(src.match(/onMeetingNotFoundRef\.current\(\)/g)?.length).toBe(1);
  });

  it('hides the error banner for stale-session aborts and locks retry while fetching', () => {
    expect(src).not.toContain("?? 'refused'");
    expect(src).toContain('styleQuery.error.reason ? (');
    expect(src).toContain('disabled={isReadOnly || styleQuery.isFetching}');
    expect(src).toContain('busy={styleQuery.isFetching}');
  });

  it('keeps guardrail markers', () => {
    expect(src).toContain('staleTime: Infinity');
    expect(src).toContain('refetchOnWindowFocus: false');
    expect(src).not.toContain(['@ludy', 'kernel-contract'].join('/'));
    expect(src).not.toContain('—');
    expect(src).not.toMatch(/^\s{2}(?:shareActingRef|shareSeqRef|scopeRef)\.current\s*=/m);
  });
});
