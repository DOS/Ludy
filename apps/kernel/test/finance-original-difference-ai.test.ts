// SPDX-License-Identifier: AGPL-3.0-only
// The coworker's words on the originals that arrived after an invoice was posted, on the API side (#2376): the model is asked once with closed
// codes, never an amount, a line number or a word of the original; an answer is kept by org, language and codes; every state with no model text
// (no model, a spent budget, too many calls, a failed call or a refused text) is named, never quoted, and the originals with their figures always come.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AiBudgetExhaustedError, type OriginalDifferenceNoteFacts, type OriginalDifferenceNoteResult } from '@ludy/agent';
import type { OriginalsFacts } from '@ludy/mod-finance';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { ORIGINAL_DIFFERENCE_NOTE_KEEP_MS, ORIGINAL_DIFFERENCE_NOTE_REFUSED_KEEP_MS, explainOriginals, originalDifferenceAi } from '../src/finance-original-difference-ai.ts';

const ORG = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';
const FILE = '33333333-3333-4333-8333-333333333333';
const DIFFERS: OriginalsFacts = {
  originals: [
    {
      fileId: FILE,
      filename: 'hd-canary-9876.xml',
      receivedAt: '2026-11-02T08:00:00.000Z',
      differs: true,
      signature: { status: 'unverified', reason: null },
      difference: {
        currency: null,
        currencyCode: 'VND',
        fields: [{ field: 'total', posted: '2090000', read: '1980000', delta: '-110000' }],
        linesComparison: 'same_count',
        lineCounts: null,
        lines: [{ lineNo: 3, posted: '-100000', read: '-200000', delta: '-100000' }],
      },
    },
  ],
};
const MATCHES: OriginalsFacts = { originals: [{ ...(DIFFERS.originals[0] as OriginalsFacts['originals'][number]), differs: false, signature: { status: 'verified', reason: null }, difference: null }] };
const TEXT = 'Hóa đơn gốc đọc tổng tiền thấp hơn hóa đơn trong sổ; đáng so sánh các con số bên cạnh.';
const OK: OriginalDifferenceNoteResult = { kind: 'note', text: TEXT };

function setup(answer: ((facts: OriginalDifferenceNoteFacts) => Promise<OriginalDifferenceNoteResult>) | null, budget = new DraftBudget()) {
  const asked: OriginalDifferenceNoteFacts[] = [];
  const ai = originalDifferenceAi(answer ? { originalDifferenceNote: async (facts) => (asked.push(facts), answer(facts)) } : null, budget);
  return { ai, asked };
}

afterEach(() => vi.restoreAllMocks());

describe('explainOriginals', () => {
  it('asks the model once with closed codes and nothing of the original, and answers with its text and the originals as code worked them out', async () => {
    const { ai, asked } = setup(async () => OK);
    const out = await explainOriginals(ai, ORG, USER, DIFFERS, 'vi');
    expect(out).toEqual({ ai: 'used', originals: DIFFERS.originals, note: TEXT });
    expect(asked).toEqual([{ language: 'vi', originals: 'one', currencyDiffers: false, fields: [{ field: 'total', direction: 'lower' }], lines: 'some_differ', signatures: ['unverified'] }]);
    const sent = JSON.stringify(asked);
    for (const secret of ['canary', '9876', '2090000', '1980000', '110000', FILE, 'hd-']) expect(sent).not.toContain(secret);
  });

  it('shows the originals and asks no model with no model, and when no original needs a look', async () => {
    expect(await explainOriginals(setup(null).ai, ORG, USER, DIFFERS, 'en')).toEqual({ ai: 'off', originals: DIFFERS.originals, note: '' });
    const { ai, asked } = setup(async () => OK);
    expect(await explainOriginals(ai, ORG, USER, MATCHES, 'vi')).toEqual({ ai: 'off', originals: MATCHES.originals, note: '' });
    expect(asked).toEqual([]);
  });

  it('keeps an answer by org, language and the codes, and asks again after the time or for other codes', async () => {
    const { ai, asked } = setup(async () => OK);
    const now = 1_000;
    await explainOriginals(ai, ORG, USER, DIFFERS, 'vi', () => now);
    expect((await explainOriginals(ai, ORG, USER, DIFFERS, 'vi', () => now + 1000)).note).toBe(TEXT);
    // The same codes with other amounts reuse the answer: the model was never told an amount.
    const other = { originals: [{ ...(DIFFERS.originals[0] as OriginalsFacts['originals'][number]), difference: { ...(DIFFERS.originals[0]?.difference as NonNullable<OriginalsFacts['originals'][number]['difference']>), fields: [{ field: 'total' as const, posted: '300', read: '100', delta: '-200' }] } }] };
    expect((await explainOriginals(ai, ORG, USER, other, 'vi', () => now + 2000)).note).toBe(TEXT);
    expect(asked).toHaveLength(1);
    await explainOriginals(ai, ORG, USER, DIFFERS, 'vi', () => now + ORIGINAL_DIFFERENCE_NOTE_KEEP_MS + 1);
    await explainOriginals(ai, ORG, USER, DIFFERS, 'en', () => now + ORIGINAL_DIFFERENCE_NOTE_KEEP_MS + 2);
    await explainOriginals(ai, '55555555-5555-4555-8555-555555555555', USER, DIFFERS, 'vi', () => now + ORIGINAL_DIFFERENCE_NOTE_KEEP_MS + 3);
    expect(asked).toHaveLength(4);
  });

  it('keeps a refusal for a shorter while and never keeps a transport failure', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { ai, asked } = setup(async () => ({ kind: 'none', code: 'REFUSED' }));
    const now = 1_000;
    expect(await explainOriginals(ai, ORG, USER, DIFFERS, 'vi', () => now)).toMatchObject({ ai: 'failed', note: '', originals: DIFFERS.originals });
    expect(await explainOriginals(ai, ORG, USER, DIFFERS, 'vi', () => now + 1000)).toMatchObject({ ai: 'failed' });
    expect(asked).toHaveLength(1);
    await explainOriginals(ai, ORG, USER, DIFFERS, 'vi', () => now + ORIGINAL_DIFFERENCE_NOTE_REFUSED_KEEP_MS + 1);
    expect(asked).toHaveLength(2);
    expect(ORIGINAL_DIFFERENCE_NOTE_REFUSED_KEEP_MS).toBeLessThan(ORIGINAL_DIFFERENCE_NOTE_KEEP_MS);
    const failing = setup(async () => {
      throw new Error('upstream down');
    });
    await explainOriginals(failing.ai, ORG, USER, DIFFERS, 'vi', () => now);
    await explainOriginals(failing.ai, ORG, USER, DIFFERS, 'vi', () => now + 1000);
    expect(failing.asked).toHaveLength(2);
  });

  it('names a failed call and a spent budget, still shows the originals, and quotes neither', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const failed = setup(async () => {
      throw new Error('upstream said: 2090000 canary');
    });
    expect(await explainOriginals(failed.ai, ORG, USER, DIFFERS, 'vi')).toMatchObject({ ai: 'failed', note: '', originals: DIFFERS.originals });
    const spent = setup(async () => {
      throw new AiBudgetExhaustedError('module', null);
    });
    expect(await explainOriginals(spent.ai, ORG, USER, DIFFERS, 'vi')).toMatchObject({ ai: 'budget', note: '', originals: DIFFERS.originals });
    expect(JSON.stringify(error.mock.calls)).not.toContain('2090000');
    expect(JSON.stringify(error.mock.calls)).not.toContain('canary');
  });

  it('says busy, with no call, when the member asks too often', async () => {
    const { ai, asked } = setup(async () => OK, new DraftBudget({ perUserPerMinute: 1, perOrgPerMinute: 60 }));
    await explainOriginals(ai, ORG, USER, DIFFERS, 'vi');
    const another = { originals: [{ ...(DIFFERS.originals[0] as OriginalsFacts['originals'][number]), difference: { ...(DIFFERS.originals[0]?.difference as NonNullable<OriginalsFacts['originals'][number]['difference']>), currency: { posted: 'VND', read: 'USD' } } }] };
    expect(await explainOriginals(ai, ORG, USER, another, 'vi')).toMatchObject({ ai: 'busy', note: '' });
    expect(asked).toHaveLength(1);
  });
});
