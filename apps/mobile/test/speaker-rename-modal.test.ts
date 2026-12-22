// SPDX-License-Identifier: AGPL-3.0-only
// Source-contract tests for SpeakerRenameModal hardening (#10453): fail-closed user binding,
// epoch-aware subscribe, fenced onKernelError, caught callback rejections, close guard, read-only chips.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const source = readFileSync(
  join(import.meta.dirname, '..', 'src', 'screens', 'meetings', 'SpeakerRenameModal.tsx'),
  'utf8',
);

describe('SpeakerRenameModal hardening (#10453)', () => {
  it('fails closed on user binding and never uses the fail-open check', () => {
    expect(source).not.toContain('bound === null || bound === userId');
    expect(source).toContain('userId.trim().length > 0');
    expect(source).toContain('bound.trim().length > 0');
    expect(source).toContain('bound === userId');
    expect(source.match(/isBoundTo\(bound, userId\)/g)?.length).toBeGreaterThanOrEqual(2);
  });

  it('tracks the meetings epoch in session.subscribe, purges caches even when closed, and only closes while visible', () => {
    const start = source.indexOf('session.subscribe(');
    expect(start).toBeGreaterThan(-1);
    const block = source.slice(start - 200, start + 900);
    expect(block).not.toContain('if (!visible) return undefined;');
    expect(block).toContain('nextEpoch === subscribedEpoch');
    expect(block).toContain('purgeSpeakerQueries');
    expect(block).toContain('if (visibleRef.current)');
  });

  it('fences every onKernelError callback and never reports directly', () => {
    expect(source).not.toContain('onKernelError: (err) => void session.reportKernelError(err)');
    expect(source.match(/onKernelError: fencedKernelError\(activeScope, startEpoch\)/g)?.length).toBe(3);
    expect(source).toContain('if (!isSameTenantEpoch(activeScope, startEpoch)) return;');
  });

  it('uses latest-callback refs and writes refs in an effect, not during render', () => {
    expect(source).not.toMatch(/^ {2}onCloseRef\.current = onClose;/m);
    expect(source).not.toMatch(/^ {2}scopeRef\.current = /m);
    expect(source).toContain('onScopeRevokedRef.current()');
    expect(source).toContain('onMeetingNotFoundRef.current()');
    expect(source).toContain('onLabelGoneRef.current()');
    expect(source).toContain('onRenamedRef.current(');
    expect(source).toContain("${targetLabel ?? ''}`;");
  });

  it('catches onRenamed and onLabelGone rejections and clears pendingMerge', () => {
    expect(source).toContain('await onLabelGoneRef.current();');
    const renamed = source.indexOf('await onRenamedRef.current(');
    const tail = source.slice(renamed, renamed + 700);
    expect(tail).toContain('} catch {');
    expect(tail).toContain('setPendingMerge(null);');
  });

  it('blocks a same-frame close while a submit is in flight', () => {
    expect(source).toContain('if (actingRef.current || submitting) return;');
  });

  it('wipes state on permission revocation and disables chips when read-only', () => {
    expect(source).toContain('isReadOnly, isRecorder, role]);');
    expect(source.match(/disabled=\{submitting \|\| isReadOnly\}\n\s+onPress=\{\(\) => \{/g)?.length).toBe(3);
  });

  it('keeps required markers and never imports the kernel contract', () => {
    for (const marker of [
      'onCloseRef.current()',
      'minHeight: 48',
      'minWidth: 48',
      'isSameTenantEpoch',
      'requestSeqRef',
      'session.subscribe',
      'pendingMerge',
    ]) {
      expect(source).toContain(marker);
    }
    expect(source).not.toContain('@ludy/kernel-contract');
  });
});
