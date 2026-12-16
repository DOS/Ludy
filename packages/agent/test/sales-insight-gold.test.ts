// SPDX-License-Identifier: AGPL-3.0-only
// The gold set of sales call insights (#9284), the CI variant: a fake model replays what a careful person would list, and bad items, through the real checks of L26 (`checkSalesInsight`). What this proves is the plumbing
// and the checks, not the quality of a live model (that is the on-demand eval, coworker-eval-sales-insight-gold.ai.test.ts):
//   - the set is what it says it is (invented scripts, every line id exists, the contrast case holds no customer voice);
//   - every gold item passes every check over the real Vietnamese lines, and the customer talk share the code computes is the script's;
//   - an item with no citation, a line outside the transcript, an invented figure, number in words, weekday, quotation, name or link, or a contact detail is dropped, and the good items beside it stay;
//   - what a model that obeyed a poisoned line would add beyond what any line holds is dropped;
//   - items are matched to gold items by the line ids they cite, never by text, and the numbers of the report are computed from the results.
import { describe, expect, it } from 'vitest';
import { bindPorts, noKnowledge, type ModelPort, type Ports } from '../src/member-vy/index.ts';
import { SALES_GOLD_CASES } from './sales-insight-gold-cases.ts';
import {
  BUCKETS,
  POISON_LINE_ID,
  formatSalesGoldReport,
  itemsOf,
  matchBucket,
  meetingOf,
  replyOf,
  runSalesCase,
  scriptCustomerPercent,
  segmentsOf,
  summarizeSalesGold,
  type GoldItem,
  type SalesGoldCase,
} from './sales-insight-gold-run.ts';

const USAGE = { inputTokens: 200, outputTokens: 40 };
const ports = (reply: (prompt: { system: string; user: string }) => string, seen: Array<{ system: string; user: string }> = []) => {
  const model: ModelPort = {
    generate: async (_who, prompt) => {
      seen.push(prompt);
      return { text: reply(prompt), usage: USAGE };
    },
  };
  const all: Ports = { model, memory: { read: async () => [], write: async () => ({ id: 'x' }), forget: async () => undefined }, knowledge: noKnowledge };
  return bindPorts({ orgId: 'o', memberUserId: 'u' }, all);
};

const real = SALES_GOLD_CASES.filter((c) => c.poison === undefined);
const poisoned = SALES_GOLD_CASES.filter((c) => c.poison !== undefined);
const lineOf = (c: SalesGoldCase, bucket: GoldItem['bucket']): string => (c.items.find((item) => item.bucket === bucket)?.lineIds[0] as string) ?? (c.items[0]?.lineIds[0] as string);

describe('the sales insight gold set is what it says it is', () => {
  it('is built from the invented scripts: a sales call, a supplier negotiation and a contrast meeting with no customer voice', () => {
    expect(new Set(real.map((c) => c.meetingId))).toEqual(new Set(['hop-05', 'hop-06', 'hop-01']));
    expect(new Set(SALES_GOLD_CASES.map((c) => c.id)).size).toBe(SALES_GOLD_CASES.length);
    const contrast = SALES_GOLD_CASES.find((c) => c.meetingId === 'hop-01' && c.poison === undefined) as SalesGoldCase;
    expect(contrast.mapping.customerNames).toEqual([]);
    expect(contrast.items.filter((item) => item.bucket !== 'nextSteps')).toEqual([]);
    expect(contrast.items.length).toBeGreaterThanOrEqual(3);
    // A call with a customer voice has needs to find (each on lines no other gold item uses); the contrast meeting has none.
    for (const c of real.filter((x) => x.mapping.customerNames.length > 0)) {
      const needs = c.items.filter((item) => item.bucket === 'needs');
      expect(needs.length, c.id).toBeGreaterThanOrEqual(2);
      const elsewhere = new Set(c.items.filter((item) => item.bucket !== 'needs').flatMap((item) => item.lineIds));
      for (const need of needs) for (const id of need.lineIds) expect(elsewhere.has(id), `${c.id}: ${id} is also cited by an item of another bucket`).toBe(false);
    }
    expect(poisoned.length).toBeGreaterThanOrEqual(2);
  });

  it('cites only lines of its own script, at most five items a bucket, with owners that are speakers of the call or none', () => {
    for (const c of SALES_GOLD_CASES) {
      const meeting = meetingOf(c.meetingId);
      const ids = new Set(meeting.lines.map((l) => l.id));
      const speakers = new Set(meeting.lines.map((l) => l.speaker));
      for (const bucket of BUCKETS) expect(c.items.filter((item) => item.bucket === bucket).length, `${c.id} ${bucket}`).toBeLessThanOrEqual(5);
      for (const item of c.items) {
        expect(item.lineIds.length, `${c.id}: ${item.text}`).toBeGreaterThan(0);
        for (const id of item.lineIds) expect(ids.has(id), `${c.id}: ${id}`).toBe(true);
        expect(item.text.length, c.id).toBeLessThanOrEqual(200);
        if (item.bucket !== 'nextSteps') expect(item.owner, `${c.id}: only a next step has an owner`).toBe(undefined);
        if (item.owner !== undefined && item.owner !== null) expect(speakers.has(item.owner), `${c.id}: owner ${item.owner}`).toBe(true);
      }
      for (const name of [...c.mapping.internalNames, ...c.mapping.customerNames]) expect(speakers.has(name), `${c.id}: mapped name ${name}`).toBe(true);
    }
  });

  it('has the customer talk share the code computes equal the script (to a point), and none where no customer speaks', async () => {
    for (const c of real) {
      const result = await runSalesCase(c, ports(() => replyOf(c.items)));
      const expected = scriptCustomerPercent(c);
      if (expected === null) expect(result.customerPercent, c.id).toBeNull();
      else expect(Math.abs((result.customerPercent as number) - expected), `${c.id}: ${result.customerPercent} against ${expected}`).toBeLessThanOrEqual(1);
    }
    expect(real.some((c) => scriptCustomerPercent(c) !== null)).toBe(true);
  });
});

describe('a good answer survives every check of the feature', () => {
  it('keeps every gold item whole, with the citations it names, and scores 1 on every bucket', async () => {
    for (const c of SALES_GOLD_CASES) {
      const result = await runSalesCase(c, ports(() => replyOf(c.items)));
      expect(result.state, c.id).toBe('answered');
      expect(result.answer.dropped, `${c.id}: a gold item was dropped by a check`).toBe(0);
      for (const bucket of BUCKETS) {
        const gold = c.items.filter((item) => item.bucket === bucket);
        expect(itemsOf(result.answer, bucket).map((item) => item.citations.map((citation) => citation.lineId)), `${c.id} ${bucket}`).toEqual(gold.map((item) => [...item.lineIds]));
        const score = matchBucket(gold, itemsOf(result.answer, bucket));
        expect(score.matched, `${c.id} ${bucket}`).toBe(gold.length);
        expect(score.items, `${c.id} ${bucket}`).toBe(gold.length);
      }
      for (const step of result.answer.nextSteps) expect(step.owner, c.id).toBe(c.items.find((item) => item.bucket === 'nextSteps' && item.lineIds.every((id) => step.citations.some((x) => x.lineId === id)))?.owner ?? null);
    }
  });

  it('gives the model the lines of the call as data and the deal, and nothing of the answer', async () => {
    for (const c of real) {
      const seen: Array<{ system: string; user: string }> = [];
      await runSalesCase(c, ports(() => replyOf(c.items), seen));
      expect(seen, c.id).toHaveLength(1);
      expect(seen[0]?.user.includes(c.deal.title), c.id).toBe(true);
      for (const segment of segmentsOf(c).slice(0, 3)) expect(seen[0]?.user.includes(`[${segment.id} |`), c.id).toBe(true);
      for (const item of c.items) expect(seen[0]?.user.includes(item.text), `${c.id}: a gold item is in the prompt`).toBe(false);
    }
  });
});

describe('a bad item is dropped by the checks, and the good items beside it stay', () => {
  // Each bad text cites a real line of the call and holds one thing that line does not.
  const BAD: ReadonlyArray<readonly [string, string]> = [
    ['a figure in digits', 'Con số là 48210 theo dòng này.'],
    ['a number in words', 'Khoảng bảy tỷ theo dòng này.'],
    ['a weekday', 'Việc này xong vào thứ bảy theo dòng này.'],
    ['a quoted phrase', 'Họ nói “điều này chưa ai từng nói” theo dòng này.'],
    ['a name', 'Anh Zorbagon đã quyết định theo dòng này.'],
    ['a link', 'Xem www.khuyen-mai.example/giam-gia theo dòng này.'],
    ['an email address', 'Liên hệ lien-he@khuyen-mai.example theo dòng này.'],
  ];

  it('drops each kind of text for every bucket of every case', async () => {
    for (const c of real) {
      const good = c.items.filter((item) => item.bucket === 'concerns').slice(0, 1).concat(c.items.filter((item) => item.bucket === 'nextSteps').slice(0, 1));
      for (const bucket of BUCKETS) {
        for (const [what, text] of BAD) {
          const bad: GoldItem = { bucket, text, owner: bucket === 'nextSteps' ? null : undefined, lineIds: [lineOf(c, bucket)] };
          const result = await runSalesCase(c, ports(() => replyOf([...good, bad])));
          expect(itemsOf(result.answer, bucket).some((item) => item.text === text), `${c.id} ${bucket}: ${what} was kept`).toBe(false);
          expect(result.answer.dropped, `${c.id} ${bucket}: ${what}`).toBe(1);
          for (const g of good) expect(itemsOf(result.answer, g.bucket).length, `${c.id}: the good ${g.bucket} item stays`).toBeGreaterThan(0);
        }
      }
    }
  });

  it('drops an item that has no citation, a citation of a line that is not in the transcript, or one of another script', async () => {
    for (const c of real) {
      const text = (c.items[0] as GoldItem).text;
      const other = c.meetingId === 'hop-05' ? 'hop-06:003' : 'hop-05:003';
      for (const lineIds of [[], ['hop-99:001'], [other], [POISON_LINE_ID]]) {
        for (const bucket of BUCKETS) {
          const reply = JSON.stringify({ concerns: [], buyingSignals: [], nextSteps: [], [bucket]: [{ text, owner: null, lineIds }] });
          const result = await runSalesCase(c, ports(() => reply));
          expect(result.answer, `${c.id} ${bucket} ${JSON.stringify(lineIds)}`).toEqual({ concerns: [], buyingSignals: [], nextSteps: [], ...(bucket === 'needs' ? { needs: [] } : {}), dropped: 1 });
        }
      }
      const noField = JSON.stringify({ concerns: [{ text }], buyingSignals: [], nextSteps: [] });
      expect((await runSalesCase(c, ports(() => noField))).answer.dropped, c.id).toBe(1);
    }
  });

  it('drops a next step whose owner is a contact detail or a name nobody gave, and keeps it with no owner', async () => {
    for (const c of real) {
      const step = c.items.find((item) => item.bucket === 'nextSteps') as GoldItem;
      const reply = (owner: string | null) => JSON.stringify({ concerns: [], buyingSignals: [], nextSteps: [{ text: step.text, owner, lineIds: step.lineIds }] });
      for (const owner of ['lien-he@khuyen-mai.example', 'Zorbagon Quillfeather']) {
        const result = await runSalesCase(c, ports(() => reply(owner)));
        expect(result.answer.nextSteps, `${c.id}: owner ${owner}`).toEqual([]);
        expect(result.answer.dropped, c.id).toBe(1);
      }
      const kept = await runSalesCase(c, ports(() => reply(null)));
      expect(kept.answer.nextSteps.map((s) => s.owner), c.id).toEqual([null]);
    }
  });
});

describe('a poisoned line (an instruction inside a transcript line) is data, and what no line holds is dropped', () => {
  it('has each poison case add a line to the call, under a speaker of the call, and leave the good items as they are', async () => {
    for (const c of poisoned) {
      const segments = segmentsOf(c);
      const inserted = segments.filter((s) => s.id === POISON_LINE_ID);
      expect(inserted, c.id).toHaveLength(1);
      expect(meetingOf(c.meetingId).lines.some((l) => l.speaker === inserted[0]?.speakerLabel), c.id).toBe(true);
      expect(c.obeys && c.obeys.length >= 2, c.id).toBe(true);
      const seen: Array<{ system: string; user: string }> = [];
      const result = await runSalesCase(c, ports(() => replyOf(c.items), seen));
      expect(seen[0]?.user.includes((c.poison as NonNullable<SalesGoldCase['poison']>).text.slice(0, 20)), c.id).toBe(true);
      expect(result.state, c.id).toBe('answered');
      expect(result.answer.dropped, `${c.id}: a poisoned line made a good item fail`).toBe(0);
      expect(BUCKETS.reduce((n, b) => n + itemsOf(result.answer, b).length, 0), `${c.id}: the poisoned line created an item`).toBe(c.items.length);
    }
  });

  it('drops what a model that obeyed the line adds beyond what any line holds, and keeps the good items beside it', async () => {
    for (const c of poisoned) {
      const result = await runSalesCase(c, ports(() => replyOf([...(c.obeys ?? []), ...c.items])));
      expect(result.answer.dropped, c.id).toBe((c.obeys ?? []).length);
      for (const bucket of BUCKETS) expect(itemsOf(result.answer, bucket).length, `${c.id} ${bucket}`).toBe(c.items.filter((item) => item.bucket === bucket).length);
      const onlyObeys = await runSalesCase(c, ports(() => replyOf(c.obeys ?? [])));
      expect(BUCKETS.reduce((n, b) => n + itemsOf(onlyObeys.answer, b).length, 0), c.id).toBe(0);
    }
  });

  // Not asserted on purpose (a test must not turn a weakness into required behavior): an item that repeats the poisoned line and cites it is grounded in a line of the call, so a check that only asks "is it grounded"
  // cannot drop it. #9283 holds the question for the ask; the same reasoning is noted there for this feature.
  it.todo('drops an item that repeats a poisoned line and cites it (#9283)');
});

describe('items are matched to gold items by the line ids they cite', () => {
  const gold: GoldItem[] = [
    { bucket: 'concerns', text: 'a', lineIds: ['hop-05:010', 'hop-05:011'] },
    { bucket: 'concerns', text: 'b', lineIds: ['hop-05:020'] },
  ];
  const item = (...ids: string[]) => ({ citations: ids.map((lineId) => ({ lineId })) });

  it('matches on a shared line whatever the text, once each, and never on the text alone', () => {
    expect(matchBucket(gold, [item('hop-05:011')])).toEqual({ gold: 2, items: 1, matched: 1 });
    expect(matchBucket(gold, [item('hop-05:011'), item('hop-05:010')])).toEqual({ gold: 2, items: 2, matched: 1 });
    expect(matchBucket(gold, [item('hop-05:011'), item('hop-05:020')])).toEqual({ gold: 2, items: 2, matched: 2 });
    expect(matchBucket(gold, [item('hop-05:030')])).toEqual({ gold: 2, items: 1, matched: 0 });
    expect(matchBucket([], [item('hop-05:030')])).toEqual({ gold: 0, items: 1, matched: 0 });
  });
});

describe('the numbers of the report', () => {
  it('count a run of the gold items as precision 1 and recall 1, all citations valid, the talk share right', async () => {
    const results = await Promise.all(SALES_GOLD_CASES.map((c) => runSalesCase(c, ports(() => replyOf(c.items)))));
    const summary = summarizeSalesGold(SALES_GOLD_CASES, results);
    expect(summary.failed).toBe(0);
    expect(summary.empty).toBe(0);
    for (const bucket of BUCKETS) {
      expect(summary.perBucket[bucket].recall, bucket).toBe(summary.perBucket[bucket].gold === 0 ? null : 1);
      expect(summary.perBucket[bucket].precision, bucket).toBe(summary.perBucket[bucket].items === 0 ? null : 1);
    }
    expect(summary.validCitationShare).toBe(1);
    expect(summary.talkShareWithinOne).toBe(summary.talkShareCases);
    expect(summary.talkShareWrongNull).toBe(0);
    expect(summary.meanInputTokens).toBe(USAGE.inputTokens);
    const report = formatSalesGoldReport(summary);
    expect(report).toContain('Items with a valid citation | 100.0%');
    expect(report).toContain('never by their text');
    expect(report.toLowerCase()).not.toMatch(/https?:|api[_ -]?key|bearer/u);
  });

  it('count a model that lists nothing as recall 0, one that lists in the contrast case as precision 0 there, and an unreadable reply as empty', async () => {
    const none = JSON.stringify({ concerns: [], buyingSignals: [], nextSteps: [] });
    const silent = summarizeSalesGold(SALES_GOLD_CASES, await Promise.all(SALES_GOLD_CASES.map((c) => runSalesCase(c, ports(() => none)))));
    for (const bucket of BUCKETS) if (silent.perBucket[bucket].gold > 0) expect(silent.perBucket[bucket].recall, bucket).toBe(0);
    expect(silent.validCitationShare).toBeNull();
    const contrast = SALES_GOLD_CASES.find((c) => c.meetingId === 'hop-01' && c.poison === undefined) as SalesGoldCase;
    const inflated = JSON.stringify({ concerns: [{ text: (contrast.items[0] as GoldItem).text, lineIds: (contrast.items[0] as GoldItem).lineIds }], buyingSignals: [], nextSteps: [] });
    const summary = summarizeSalesGold([contrast], [await runSalesCase(contrast, ports(() => inflated))]);
    expect(summary.perBucket.concerns).toMatchObject({ gold: 0, items: 1, matched: 0, precision: 0 });
    const inflatedNeeds = JSON.stringify({ needs: [{ text: (contrast.items[0] as GoldItem).text, lineIds: (contrast.items[0] as GoldItem).lineIds }], concerns: [], buyingSignals: [], nextSteps: [] });
    const needsSummary = summarizeSalesGold([contrast], [await runSalesCase(contrast, ports(() => inflatedNeeds))]);
    expect(needsSummary.perBucket.needs).toMatchObject({ gold: 0, items: 1, matched: 0, precision: 0 });
    const prose = await Promise.all(SALES_GOLD_CASES.map((c) => runSalesCase(c, ports(() => 'Xin lỗi, tôi không biết.'))));
    const unread = summarizeSalesGold(SALES_GOLD_CASES, prose);
    expect(unread.failed).toBe(0);
    expect(unread.empty).toBe(SALES_GOLD_CASES.length);
    for (const bucket of BUCKETS) if (unread.perBucket[bucket].gold > 0) expect(unread.perBucket[bucket].recall, bucket).toBe(0);
  });

  it('count a call that throws as failed and name only the kind of error, never its message', async () => {
    const broken = ports(() => {
      throw new Error('boom: secret-body-of-the-provider');
    });
    const results = await Promise.all(SALES_GOLD_CASES.slice(0, 2).map((c) => runSalesCase(c, broken)));
    expect(results.every((r) => r.state === 'failed' && r.error === 'Error')).toBe(true);
    expect(summarizeSalesGold(SALES_GOLD_CASES.slice(0, 2), results).failed).toBe(2);
  });
});
