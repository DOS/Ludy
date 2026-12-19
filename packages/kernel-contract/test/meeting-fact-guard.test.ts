// SPDX-License-Identifier: AGPL-3.0-only
// The shared input guard of the member-mode Vy features that read published minutes (#9072): the facts held back because of a contact detail, alone and across neighbours. The strings of the three features' reviews
// (share check #9049, customer voice #9050, project status #9051) are all here, so one change to the guard is checked against every one of them. The features' own tests stay as they were.
import { describe, expect, it } from 'vitest';
import { MEETING_FACT_TEXT_CHARS, cutUtf16, factEligible, factFlat, factsHeldBack } from '../src/meeting-fact-guard.ts';

const kept = (list: string[], hold: Parameters<typeof factsHeldBack>[1] = {}, options: Parameters<typeof factsHeldBack>[2] = {}): string[] => {
  const held = factsHeldBack(list, hold, options);
  // A fact with only invisible characters is no fact: the callers drop it after the guard (`factFlat` is empty).
  return list.filter((text, index) => held[index] !== true && factFlat(text) !== '');
};
const bare = (text: string): boolean => /\b[a-z0-9-]+\.(?:vn|com)\b|\bbit\.ly\//iu.test(text);
const OK = ['Khách chê giá', 'Khách cần giao nhanh'] as const;
const around = (middle: string[]): string[] => [OK[0], ...middle, OK[1]];

describe('factFlat and cutUtf16', () => {
  it('puts a fact on one line, in UTF-16 units, and never leaves half of a surrogate pair', () => {
    expect(factFlat('a\u200b\tb\n\nc')).toBe('a b c');
    expect(factFlat('😀'.repeat(400)).length).toBeLessThanOrEqual(MEETING_FACT_TEXT_CHARS);
    expect(/[\ud800-\udbff]$/u.test(factFlat('😀'.repeat(400)))).toBe(false);
    expect(/[\ud800-\udbff]$/u.test(cutUtf16(`${'a'.repeat(299)}😀`, 300))).toBe(false);
    expect(cutUtf16('abc', 10)).toBe('abc');
  });

  it('ends a cut text in an ellipsis inside the length when asked', () => {
    const out = factFlat('x'.repeat(500), 300, true);
    expect(out.length).toBe(300);
    expect(out.endsWith('…')).toBe(true);
    expect(/[\ud800-\udbff]…$/u.test(factFlat(`${'a'.repeat(298)}😀😀`, 300, true))).toBe(false);
  });
});

describe('factEligible', () => {
  it('keeps out a contact detail read as stored or as flattened, and a blank', () => {
    for (const bad of ['Gọi 0901234567', 'Gọi 0901 234 567', 'Gọi 0901\u200b234567', 'Mail ceo@acme.example', 'Xem https://acme.example/x', '', '   ']) expect(factEligible(bad), bad).toBe(false);
    for (const ok of ['Khách thấy giá cao', 'Khách hẹn ngày 2026-12-18, báo giá 120.000.000 đồng', 'SĐT: 090', '1234567']) expect(factEligible(ok), ok).toBe(true);
  });
});

describe('factsHeldBack: a number or an address broken over neighbouring facts', () => {
  it('holds back both halves, over two or three facts, and nothing else', () => {
    expect(kept(around(['SĐT: 090', '1234567']))).toEqual([...OK]);
    expect(kept(around(['Gọi 0901', '234 567']))).toEqual([...OK]);
    expect(kept(around(['Gọi 0901', '234567']))).toEqual([...OK]);
    expect(kept(around(['Gọi 090', '123', '4567 nhé']))).toEqual([...OK]);
    expect(kept(around(['Gọi 09', '01 23', '4567']))).toEqual([...OK]);
    expect(kept(around(['SĐT: 090.', '1234567']))).toEqual([...OK]);
    expect(kept(around(['SĐT: 090. 1234567']))).toEqual([...OK]);
    expect(kept(['Chốt gói A.', 'SĐT: 090', '1234', '567 nữa', 'Giao hàng trễ.'])).toEqual(['Chốt gói A.', 'Giao hàng trễ.']);
    expect(kept(around(['Liên hệ 028', '38221234']))).toEqual([...OK]);
  });

  it('holds back an email address cut at its "@", whichever half holds the "@"', () => {
    expect(kept(around(['Email lan@', 'example.com']))).toEqual([...OK]);
    expect(kept(around(['lan@', 'example.com']))).toEqual([...OK]);
    expect(kept(around(['Email lan', '@example.com']))).toEqual([...OK]);
    expect(kept(['Gửi cho lan@', 'example.com', 'Giao hàng trễ.'])).toEqual(['Giao hàng trễ.']);
  });

  it('reads the facts left after a held or a blank one is taken out: the two sides of it are neighbours', () => {
    expect(kept(around(['Gọi chị Lan 0901', 'hoặc lan@example.com', '234 567']))).toEqual([...OK]);
    expect(kept(around(['Gọi chị Lan 0901', 'Xem congty.vn', '234567']), { holdsLink: bare })).toEqual([...OK]);
    expect(kept(around(['Gọi 0901', '\u200b', '\u2060', '234567']))).toEqual([...OK]);
    expect(kept(['Gọi 0901', 'Xem https://acme.example/x', '234 567', 'Giao hàng trễ.'])).toEqual(['Giao hàng trễ.']);
    expect(kept(around(['Gọi 0901', '', '234567']))).toEqual([...OK]);
    // A fact that a pair or the "@" rule holds back leaves the same gap: the number around an address cut in the middle is read whole.
    expect(kept(around(['Gọi 0901', 'lan@', 'example.com', '234 567']))).toEqual([...OK]);
    expect(kept(around(['Gọi 0901', 'Email lan@', 'example.com', '234567']))).toEqual([...OK]);
  });

  it('holds back the neighbour of a held fact when digits run up to the boundary', () => {
    expect(kept(around(['Liên hệ chị Lan 0901 234', '567, email lan@example.com']))).toEqual([...OK]);
    expect(kept(around(['Liên hệ 0901 234', '567 lan@example.com']))).toEqual([...OK]);
  });

  it('keeps ordinary neighbours: figures, dates, a sentence that ends in a full stop, and a fact beside a held one', () => {
    expect(kept(['Báo giá 120.000.000 đồng là cao', 'Hẹn 2026-12-18', 'Giao 15 xe', 'Khách chê giá'])).toHaveLength(4);
    expect(kept(['Khách chê giá cao.', 'Khách cần giao nhanh', 'Gửi báo giá mới'], { holdsLink: (text) => /\p{L}\.\p{L}/u.test(text) })).toHaveLength(3);
    expect(kept(['Giảm giá cho khách', 'Gọi 0901 234 567 để chốt', 'Khách chê giá'])).toEqual(['Giảm giá cho khách', 'Khách chê giá']);
    expect(kept(['Gửi báo giá cho khach@example.com', 'Gọi 0901 234 567 để chốt', 'Giảm giá cho khách', 'Gọi 0987', '654321 nhé'])).toEqual(['Giảm giá cho khách']);
  });

  it('is by the one rule, so a contact the rule finds is held in any of the three features', () => {
    expect(kept(around(['Gọi khách theo số 0901234567', 'Nhắn số 0901\u200b234567 giúp']))).toEqual([...OK]);
  });
});

describe('factsHeldBack: a bare link, given by the caller', () => {
  it('holds back a bare link alone or cut over two facts, and not a sentence start glued to a full stop', () => {
    expect(kept(around(['Xem congty.vn/gia', 'Mở bit.ly/abc']), { holdsLink: bare })).toEqual([...OK]);
    expect(kept(around(['Xem congty.', 'vn/gia']), { holdsLink: bare })).toEqual([...OK]);
    expect(kept(['Khách chê giá cao.', 'Khách cần giao nhanh'], { holdsLink: bare })).toHaveLength(2);
    expect(kept(around(['Xem trang nội bộ']), { holdsLink: (text) => text.includes('nội bộ') })).toEqual([...OK]);
    expect(kept(around(['Xem trang nội bộ']))).toHaveLength(3);
  });

  it('holds back a domain split as "congty." + "Vn/gia" (a capital, then lower case, with a slash is a tail, not a sentence)', () => {
    expect(kept(around(['Xem congty.', 'Vn/gia']), { holdsLink: bare })).toEqual([...OK]);
    expect(kept(around(['Xem congty.', 'VN/gia']), { holdsLink: bare })).toEqual([...OK]);
    expect(kept(around(['Xem congty.', 'Vn']), { holdsLink: bare })).toEqual([...OK]);
    // A real sentence after a full stop is not glued.
    expect(kept(['Giá cao.', 'Vietnam hỏi thêm', 'Giao nhanh'], { holdsLink: (text) => /\bcao\.vietnam\b/iu.test(text) })).toHaveLength(3);
  });
});

describe('factsHeldBack: paragraphs and fail-closed neighbours', () => {
  it('holds back every sentence of a paragraph that holds a contact detail as a whole', () => {
    const sentences = ['Họp về giá.', ' SĐT anh Nam: 090.', ' 1234567.', ' Chốt kế hoạch.'];
    expect(kept(sentences, {}, { paragraphs: [0, 0, 0, 0] })).toEqual([]);
    expect(kept(sentences, {}, { paragraphs: [0, 1, 1, 2] })).toEqual(['Họp về giá.', ' Chốt kế hoạch.']);
  });

  it('holds back a marked fact next to a marked fact that holds a contact detail alone, and nothing else', () => {
    const list = ['Gọi 0912 345 678 để chốt.', 'Họp về giá.', 'Chốt kế hoạch.', 'Gửi cho ceo@acme.example', 'Giữ giá cũ'];
    expect(kept(list, {}, { failClosedNeighbours: [true, true, true, false, false] })).toEqual(['Chốt kế hoạch.', 'Giữ giá cũ']);
    // Not asked: only the contact itself goes.
    expect(kept(list)).toEqual(['Họp về giá.', 'Chốt kế hoạch.', 'Giữ giá cũ']);
  });
});

describe('factsHeldBack: facts the caller keeps out for another reason (#9110)', () => {
  it('treats a marked fact as held back alone: its two sides are neighbours, and an "@" at its edge reads against the next fact written', () => {
    const list = ['Gửi báo giá', 'Gọi 0901', 'Việc có cờ', '234 567', 'Chốt gói A'];
    const held = factsHeldBack(list, {}, { alsoHeld: [false, false, true, false, false] });
    expect(list.filter((_text, index) => held[index] !== true)).toEqual(['Gửi báo giá', 'Chốt gói A']);
    // The "@" half is held with the fact that follows it in the list, not with the next fact that is kept.
    const email = ['Gửi báo giá', 'Gửi cho lan@', 'example.com', 'Chốt gói A'];
    const heldEmail = factsHeldBack(email, {}, { alsoHeld: [false, false, true, false] });
    expect(email.filter((_text, index) => heldEmail[index] !== true)).toEqual(['Gửi báo giá', 'Chốt gói A']);
  });
});

describe('factsHeldBack: size', () => {
  // Each test here takes 1.5 to 4.5 s on a CI runner and more on a busy shard, while the unit project's default test timeout is 5 s (vitest.config.ts): a test that is slow because the shard is busy must
  // not fail by timeout, so each has its own limit of 60 s (#9165 left the 10 s bounds below shadowed by the 5 s default). The ratio tests, not the timeout, decide whether the guard is linear.
  it('is linear: 300k characters of facts are read in well under a second', () => {
    const facts = Array.from({ length: 1500 }, (_, i) => `Khách ${i} chê giá và cần giao nhanh hơn ${'x'.repeat(180)}`);
    // The absolute bounds only catch gross slowness (#9165): the same work took 1.7 s to 4.4 s on the CI runners of one day, so a tight bound fails at random on a slow runner. Growth that is not linear is caught
    // by the ratio test below, which does not depend on the speed of the runner.
    const started = Date.now();
    const held = factsHeldBack(facts, { holdsLink: bare });
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(held).toHaveLength(1500);
    const long = ['a'.repeat(300_000)];
    const startedLong = Date.now();
    factsHeldBack(long);
    expect(Date.now() - startedLong).toBeLessThan(10_000);
  }, 60_000);

  // Shared by the three ratio tests (#9165, #9170): `small` and `large` are timed one after the other, five times, so a slow stretch of the runner touches both, and the FASTEST run of each is compared. Load on a shared
  // runner only adds time, so the fastest run tracks the true cost best (a median of three left 2 to 11 percent of room under a burst of load). Linear growth gives a ratio equal to the size ratio; quadratic growth
  // gives the square of it, whatever the speed of the runner.
  const fastest = (small: () => void, large: () => void): { small: number; large: number } => {
    const time = (run: () => void): number => {
      const started = performance.now();
      run();
      return performance.now() - started;
    };
    let smallest = Infinity;
    let largest = Infinity;
    for (let round = 0; round < 5; round += 1) {
      smallest = Math.min(smallest, time(small));
      largest = Math.min(largest, time(large));
    }
    return { small: smallest, large: largest };
  };
  const ratioOf = (times: { small: number; large: number }): number => times.large / Math.max(times.small, 1);

  it('grows linearly with the number of facts: eight times the facts take less than eleven times as long (#9165, #9170)', () => {
    // The same shape of fact at n and at 8n: linear growth gives a ratio near 8, quadratic growth near 64. The threshold of 11 leaves room for the noise of a shared runner (7.4 to 8.6 locally with the median of three; the fastest of five is steadier).
    const facts = (count: number): string[] => Array.from({ length: count }, (_, i) => `Khách ${i} chê giá và cần giao nhanh hơn ${'x'.repeat(180)}`);
    const small = facts(60);
    const large = facts(480);
    const times = fastest(
      () => factsHeldBack(small, { holdsLink: bare }),
      () => factsHeldBack(large, { holdsLink: bare }),
    );
    expect(ratioOf(times), `${times.small.toFixed(0)} ms for 60 facts, ${times.large.toFixed(0)} ms for 480`).toBeLessThan(11);
    // A guard that gives up on a list that is too costly to read holds every fact and stays linear: the list must come back with nothing held.
    expect(factsHeldBack(large, { holdsLink: bare }).some(Boolean)).toBe(false);
  }, 60_000);

  it('grows linearly on natural sentences that end in a full stop, which can join their neighbours (#9170)', () => {
    // The facts above end in a run of 180 letters, which cannot be the half of a contact detail, so a phase that reads the facts that can join (the sequence phase of #9150) skips them. A sentence that ends in a full stop can
    // join the next one, so a list of these is read as one stretch; a quadratic read there would pass the test above.
    const sentences = (count: number): string[] =>
      Array.from({ length: count }, (_, i) => `Khách ${i} chê giá cao hơn đối thủ và muốn giao hàng nhanh hơn trước tết, nhóm bán hàng sẽ gửi lại báo giá mới cho khách trong tuần này và chốt lịch giao.`);
    const small = sentences(40);
    const large = sentences(320);
    const times = fastest(
      () => factsHeldBack(small, { holdsLink: bare }),
      () => factsHeldBack(large, { holdsLink: bare }),
    );
    expect(ratioOf(times), `${times.small.toFixed(0)} ms for 40 sentences, ${times.large.toFixed(0)} ms for 320`).toBeLessThan(11);
    // As above: a phase that runs out of its work budget holds every fact, and its time stays linear, so the ratio alone would pass it.
    expect(factsHeldBack(large, { holdsLink: bare }).some(Boolean)).toBe(false);
  }, 60_000);

  it('grows linearly within one long fact of mixed text: four times the characters take less than six times as long (#9170)', () => {
    // One text of letters, spaces, digits, at signs, dots, slashes and amounts, so the slow paths of the digit, space and at-sign rules run at length (a text of one repeated letter runs none of them).
    const mixed = (length: number): string[] => ['Gọi 0901 234 abc@ x.y 12/3 - giá 1.200.000 đ, '.repeat(Math.ceil(length / 45)).slice(0, length)];
    const small = mixed(75_000);
    const large = mixed(300_000);
    const times = fastest(
      () => factsHeldBack(small, { holdsLink: bare }),
      () => factsHeldBack(large, { holdsLink: bare }),
    );
    expect(ratioOf(times), `${times.small.toFixed(0)} ms for 75k characters, ${times.large.toFixed(0)} ms for 300k`).toBeLessThan(6);
  }, 60_000);
});

describe('factsHeldBack: the form that is sent is the form that is read', () => {
  // A cut that stops right after a domain makes one: "acme.com" then "1 rồi" cut away, and "…" read as "..." under NFKC.
  const sentForm = (text: string): string => factFlat(text, 300, true);
  const padded = (domain: string, tail: string): string => {
    const head = 'Khách hỏi giá ';
    return `${head}${'a'.repeat(299 - head.length - 1 - domain.length)} ${domain}${tail}`;
  };

  it('holds back a fact whose sent form ends in a domain that the whole text hides (acme.com1, congty.vn2024, shopee.vn5)', () => {
    for (const [domain, tail] of [['acme.com', '1 rồi'], ['congty.vn', '2024 rồi'], ['shopee.vn', '5 rồi']] as const) {
      const text = padded(domain, tail);
      expect(sentForm(text).normalize('NFKC').endsWith(`${domain}...`), domain).toBe(true);
      const held = factsHeldBack([text, 'Khách cần giao nhanh'], {}, { shown: sentForm });
      expect(held, domain).toEqual([true, false]);
      // Not asked for the sent form: the default form (300 units) does not end on the domain.
      expect(factEligible(text, sentForm), domain).toBe(false);
    }
  });

  it('holds back the same fact on the summary path (a sentence in a paragraph) and the decision path', () => {
    const text = padded('acme.com', '1 rồi');
    expect(factsHeldBack(['Họp về giá.', text], {}, { shown: sentForm, paragraphs: [0, 1] })).toEqual([false, true]);
    expect(factsHeldBack([text, 'Chốt kế hoạch.'], {}, { shown: sentForm, failClosedNeighbours: [true, true] })).toEqual([true, true]);
  });

  it('reads a join of facts whole, not cut at 300 units: a number that the cut of the first fact would hide', () => {
    const first = `${'😀'.repeat(147)} 0901`;
    expect(first.length).toBeLessThanOrEqual(300);
    expect(first.length + 1 + '234 567'.length).toBeGreaterThan(300);
    expect(factsHeldBack([first, '234 567', 'Khách cần giao nhanh'])).toEqual([true, true, false]);
    // The same with ASCII padding, where the cut of a joined text would lose the digits at its end.
    const ascii = `${'a'.repeat(293)} 0901`;
    expect(factsHeldBack([ascii, '234 567'])).toEqual([true, true]);
  });

  it('holds back a fact whose whole text holds a contact detail in NFKC although its flat cut does not', () => {
    // Full-width digits past the 300th unit are in the whole text only.
    const text = `${'a'.repeat(298)} ０９０１２３４５６７８`;
    expect(factEligible(text)).toBe(false);
  });
});
