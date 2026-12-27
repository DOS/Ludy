// SPDX-License-Identifier: AGPL-3.0-only
// Hardening tests for meeting-handoffs-workbench (#11379): invisible-format/NFC sanitization with emoji-ZWJ
// preservation, embedded UUID scrubbing, runtime input/callback guards, strict conflict dates, and
// procedure numbering/citation formatting.
import type { DecisionConflict, ProcedureStep } from '@ludy/kernel-contract';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  copyHandoffText,
  countPortalDraftStats,
  filterIndexedConflicts,
  filterProcedureSteps,
  formatDealUpdatePlainText,
  formatDecisionConflictsPlainText,
  formatPayPromisePlainText,
  formatPortalUpdatePlainText,
  formatProcedurePlainText,
  sanitizeHandoffInline,
  sanitizeHandoffMultiline,
  summarizeConflictReview,
  summarizeProcedureSteps,
  type NumberedProcedureStep,
} from '../src/lib/meeting-handoffs-workbench.ts';

const UUID = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a01';
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const FAMILY = '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}';
const DEAL_LABELS = { heading: 'Deal update', deal: 'Deal', step: 'Next step', due: 'Due', note: 'Note' };
const CONFLICT_LABELS = {
  heading: 'Conflicts',
  draft: 'Draft:',
  earlier: (d: string) => `Earlier (${d}):`,
  reason: 'Reason',
};

function conflict(partial: Partial<DecisionConflict>): DecisionConflict {
  return {
    draft: '',
    earlier: '',
    earlierMeetingId: UUID,
    earlierHeldOn: '2026-11-20',
    why: '',
    ...partial,
  } as DecisionConflict;
}

function step(partial: Partial<ProcedureStep>): ProcedureStep {
  return { text: '', who: null, cites: [], ...partial } as unknown as ProcedureStep;
}

describe('meeting-handoffs-workbench sanitization (#11379)', () => {
  it('strips invisible format and filler characters while keeping emoji ZWJ sequences', () => {
    const raw = `A\u00ADB\u200BC\u200CD\u200DE\u2060F\uFEFFG\u034FH\u115F\u1160I\u17B4\u17B5J\u180E\u2800\u3164\uFFA0\uFFF9K\u{E0041}L ${FAMILY}`;
    expect(sanitizeHandoffInline(raw)).toBe(`ABCDEFGHIJKL ${FAMILY}`);
    expect(sanitizeHandoffMultiline(`x\u200Dy\n${FAMILY}\u200B`)).toBe(`xy\n${FAMILY}`);
    // A dangling ZWJ after an emoji with nothing pictographic next is still removed.
    expect(sanitizeHandoffInline('\u{1F680}\u200D end')).toBe('\u{1F680} end');
  });

  it('normalizes inline and multiline output to NFC', () => {
    const nfd = 'Nguyễn Văn Anh'.normalize('NFD');
    expect(sanitizeHandoffInline(nfd)).toBe('Nguyễn Văn Anh'.normalize('NFC'));
    expect(sanitizeHandoffMultiline(`${nfd}\n${nfd}`)).toBe(`${'Nguyễn Văn Anh'.normalize('NFC')}\n${'Nguyễn Văn Anh'.normalize('NFC')}`);
  });

  it('treats invisible-only portal drafts as empty', () => {
    expect(countPortalDraftStats('\u200B \u3164\uFEFF')).toEqual({ lines: 0, words: 0, chars: 0 });
    expect(countPortalDraftStats('Dòng một\n- Dòng hai ba')).toEqual({ lines: 2, words: 6, chars: 22 });
  });
});

describe('copyHandoffText guards (#11379)', () => {
  const origNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  afterEach(() => {
    if (origNav) Object.defineProperty(globalThis, 'navigator', origNav);
    else delete (globalThis as { navigator?: unknown }).navigator;
  });

  it('returns false for invisible-only text without touching the clipboard', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { clipboard: { writeText } } });
    expect(await copyHandoffText('\u200B\u2060\uFEFF \u3164')).toBe(false);
    expect(writeText).not.toHaveBeenCalled();
  });

  it('returns false instead of throwing when the clipboard environment throws', async () => {
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      get() {
        throw new Error('blocked');
      },
    });
    await expect(copyHandoffText('Memo')).resolves.toBeTypeOf('boolean');
  });

  it('returns false when the DOM copy fallback throws outside its own guards', async () => {
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {} });
    const origDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
    try {
      Object.defineProperty(globalThis, 'document', {
        configurable: true,
        value: {
          body: { appendChild: () => undefined },
          get activeElement(): never {
            throw new Error('activeElement');
          },
          createElement: () => {
            throw new Error('createElement');
          },
        },
      });
      await expect(copyHandoffText('Memo')).resolves.toBe(false);
    } finally {
      if (origDoc) Object.defineProperty(globalThis, 'document', origDoc);
      else delete (globalThis as { document?: unknown }).document;
    }
  });
});

describe('UUID scrubbing in plain-text formatters (#11379)', () => {
  it('removes raw, parenthesized, obfuscated, and UUID-email identifiers from a deal update', () => {
    const obfuscated = `${UUID.slice(0, 8)}\u200B${UUID.slice(8)}`;
    const text = formatDealUpdatePlainText({
      dealTitle: `Acme ${obfuscated}`,
      dealStage: UUID,
      step: `Call buyer (${UUID})`,
      dueOn: '2026-12-01',
      dueItem: `Quote ${UUID}`,
      note: `Ping ${UUID}@crm.example ok\n  - keep indent`,
      labels: DEAL_LABELS,
    });
    expect(text).toBe('Deal update\nDeal: Acme\nNext step: Call buyer\nDue: 01/12/2026 (Quote)\nNote:\nPing ok\n  - keep indent');
    expect(text).not.toMatch(UUID_RE);
  });

  it('removes UUIDs from conflicts, payment promises, portal drafts, and procedures', () => {
    const conflicts = formatDecisionConflictsPlainText({
      conflicts: [conflict({ draft: `Net 30 ${UUID}`, earlier: `(${UUID}) Net 15`, why: `see ${UUID}` })],
      labels: CONFLICT_LABELS,
    });
    expect(conflicts).toBe('Conflicts\n\n1. Draft: Net 30\n   Earlier (2026-11-20): Net 15\n   Reason: see');

    const pay = formatPayPromisePlainText({
      customerName: `Acme (${UUID})`,
      promisedOn: '2026-12-05',
      citedLine: `Will pay ${UUID}`,
      labels: { heading: 'Promise', customer: 'Customer', promisedDate: 'Date', cited: 'Quote' },
    });
    expect(pay).toBe('Promise\nCustomer: Acme\nDate: 05/12/2026\nQuote: Will pay');

    const portal = formatPortalUpdatePlainText({ title: `Weekly ${UUID}`, bodyMd: `Done (${UUID}) today` });
    expect(portal).toBe('Weekly\n\nDone today');
    expect(formatPortalUpdatePlainText({ title: 'T', bodyMd: `[Quote](https://example.com/p/${UUID}) ${UUID}` })).toBe(
      `T\n\n[Quote](https://example.com/p/${UUID})`,
    );
    const england = '\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}';
    expect(sanitizeHandoffInline(`Go ${england}\u{E0041}`)).toBe(`Go ${england}`);
    const payload = '\u{1F3F4}' + [...'secretpayload'].map((c) => String.fromCodePoint(0xe0000 + c.charCodeAt(0))).join('') + '\u{E007F}';
    expect(sanitizeHandoffInline(`x ${payload}`)).toBe('x \u{1F3F4}');
    expect(sanitizeHandoffInline(`a\uFE0Fb\uFE00 \u2764\uFE0F 1\uFE0F\u20E3`)).toBe('ab \u2764\uFE0F 1\uFE0F\u20E3');
    expect(formatPortalUpdatePlainText({ title: 'T', bodyMd: `ok ${UUID.slice(0, 8)}\uFE0F${UUID.slice(8)}` })).toBe('T\n\nok');

    const tagged = `${UUID.slice(0, 8)}\u{E0000}${UUID.slice(8)}`;
    expect(formatPortalUpdatePlainText({ title: 'T', bodyMd: `ID${UUID}${UUID} [${tagged}] <${UUID}@example.com> mail ${UUID}+a@example.com.` })).toBe(
      'T\n\nID mail .',
    );

    const procedure = formatProcedurePlainText({
      title: `SOP ${UUID}`,
      steps: [{ stepNumber: 1, step: step({ text: `Open ${UUID}`, who: `Lan ${UUID}` }) }],
      formatTime: () => '00:01',
      labels: { doneBy: (who) => `by ${who}` },
    });
    expect(procedure).toBe('SOP\n\n1. Open (by Lan)');
  });
});

describe('runtime input and callback guards (#11379)', () => {
  it('returns empty output for null, non-object, or label-less input', () => {
    const bad = [null, undefined, 42, 'x'] as unknown[];
    for (const input of bad) {
      expect(formatDealUpdatePlainText(input as never)).toBe('');
      expect(formatDecisionConflictsPlainText(input as never)).toBe('');
      expect(formatPayPromisePlainText(input as never)).toBe('');
      expect(formatPortalUpdatePlainText(input as never)).toBe('');
      expect(formatProcedurePlainText(input as never)).toBe('');
    }
    expect(formatDealUpdatePlainText({ step: 'Call', note: 'n' } as never)).toBe('');
    expect(formatDecisionConflictsPlainText({ conflicts: 'nope', labels: CONFLICT_LABELS } as never)).toBe('');
  });

  it('skips null conflicts and survives a throwing earlier label', () => {
    const text = formatDecisionConflictsPlainText({
      conflicts: [null as unknown as DecisionConflict, conflict({ draft: 'A', earlier: 'B' })],
      labels: {
        ...CONFLICT_LABELS,
        earlier: () => {
          throw new Error('boom');
        },
      },
    });
    expect(text).toBe('Conflicts\n\n1. Draft: A\n   B');
  });

  it('dedupes and bounds reviewed indices for any iterable, and ignores non-iterables', () => {
    expect(summarizeConflictReview(2, [0, 0, 1, 1, 7] as unknown as ReadonlySet<number>)).toEqual({
      reviewed: 2,
      total: 2,
      unreviewed: 0,
      allReviewed: true,
    });
    for (const bad of [null, undefined, 5, {}, 'ab']) {
      expect(summarizeConflictReview(2, bad as unknown as ReadonlySet<number>).reviewed).toBe(0);
    }
    const items = [conflict({ draft: 'a' }), null as unknown as DecisionConflict, conflict({ draft: 'b' })];
    expect(filterIndexedConflicts(items, [0] as unknown as ReadonlySet<number>, 'unreviewed').map((c) => c.index)).toEqual([2]);
    expect(filterIndexedConflicts('x' as never, new Set(), 'all')).toEqual([]);
  });

  it('counts only object procedure steps and keeps original numbering when filtering', () => {
    const steps = [null, step({ text: 'a', who: 'Lan' }), 5, step({ text: 'b', who: 'Lan' })] as unknown as ProcedureStep[];
    expect(summarizeProcedureSteps(steps)).toEqual({ totalSteps: 2, speakers: [{ who: 'Lan', count: 2 }] });
    expect(summarizeProcedureSteps(null as never)).toEqual({ totalSteps: 0, speakers: [] });
    expect(filterProcedureSteps(steps, 'Lan').map((s) => s.stepNumber)).toEqual([2, 4]);
    expect(filterProcedureSteps(null as never, null)).toEqual([]);
  });

  it('survives throwing doneBy and formatTime callbacks', () => {
    const text = formatProcedurePlainText({
      title: 'SOP',
      steps: [{ stepNumber: 1, step: step({ text: 'Open', who: 'Lan', cites: [1] }) }],
      formatTime: () => {
        throw new Error('fmt');
      },
      labels: {
        doneBy: () => {
          throw new Error('label');
        },
      },
    });
    expect(text).toBe('SOP\n\n1. Open');
  });
});

describe('strict conflict dates and procedure formatting (#11379)', () => {
  it('blanks impossible ISO dates and keeps valid ISO and non-ISO dates', () => {
    const text = formatDecisionConflictsPlainText({
      conflicts: [
        conflict({ draft: 'A', earlier: 'B', earlierHeldOn: '2026-02-31' }),
        conflict({ draft: 'C', earlier: 'D', earlierHeldOn: '2026-11-20' }),
        conflict({ draft: 'E', earlier: 'F', earlierHeldOn: 'last week\u202E' }),
      ],
      labels: CONFLICT_LABELS,
    });
    expect(text).toBe(
      'Conflicts\n\n1. Draft: A\n   Earlier (): B\n\n2. Draft: C\n   Earlier (2026-11-20): D\n\n3. Draft: E\n   Earlier (last week): F',
    );
  });

  it('falls back to positional numbering for invalid step numbers and dedupes timestamps', () => {
    const steps = [
      { stepNumber: 0, step: step({ text: 'a', cites: [1, 1.4, 2, 1] }) },
      { stepNumber: 7, step: step({ text: 'b', cites: [3] }) },
      null,
      { stepNumber: Number.NaN, step: step({ text: 'c' }) },
      { stepNumber: 2.5, step: step({ text: 'd' }) },
    ] as unknown as NumberedProcedureStep[];
    const text = formatProcedurePlainText({
      title: 'SOP',
      steps,
      formatTime: (s) => `00:0${Math.floor(s)}`,
      labels: { doneBy: (who) => `by ${who}` },
    });
    expect(text).toBe('SOP\n\n1. a ([00:01] [00:02])\n7. b ([00:03])\n4. c\n5. d');
  });
});
