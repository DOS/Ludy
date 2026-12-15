// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { bindPorts, checkFollowupReply, checkMeetingFollowupReplies, FollowupReplyError, noKnowledge, type ModelPort, type ModelPrompt } from '../src/member-vy/index.ts';

const who = { orgId: '11111111-1111-4111-8111-111111111111', memberUserId: '22222222-2222-4222-8222-222222222222' };
const portsWith = (text: string, onPrompt?: (prompt: ModelPrompt) => void) =>
  bindPorts(who, {
    model: {
      generate: async (_who, prompt) => {
        onPrompt?.(prompt);
        return { text, usage: { inputTokens: 20, outputTokens: 15 } };
      },
    } satisfies ModelPort,
    memory: { read: async () => [], write: async () => ({ id: 'm1' }), forget: async () => undefined },
    knowledge: noKnowledge,
  });

const items = [
  { title: 'Gửi hợp đồng bản cuối', who: 'Lan', when: 'thứ Sáu' },
  { title: 'Chốt lịch giao hàng đợt 1', who: 'Minh', when: 'tuần sau' },
  { title: 'Cập nhật phụ lục giá', who: 'Hà', when: '15/12' },
];

const replies = [
  {
    address: 'khach@example.test',
    receivedAt: '2026-12-03T10:00:00.000Z',
    text: 'Bên anh đã nhận email. Mục hợp đồng bản cuối OK rồi, gửi qua để ký nhé. Tuy nhiên lịch giao hàng tuần sau chưa kịp đâu, dời sang đầu tháng sau giúp anh.',
  },
];

describe('checkFollowupReply (#6299)', () => {
  it('keeps exact quotes verified against cited reply and orders all items', () => {
    const out = checkFollowupReply(
      JSON.stringify({
        items: [
          { n: 2, status: 'disputed', r: 1, quote: 'lịch giao hàng tuần sau chưa kịp đâu, dời sang đầu tháng sau giúp anh.' },
          { n: 1, status: 'confirmed', r: 1, quote: 'Mục hợp đồng bản cuối OK rồi, gửi qua để ký nhé.' },
        ],
      }),
      items,
      replies,
    );
    expect(out.dropped).toBe(0);
    expect(out.items).toEqual([
      { n: 1, status: 'confirmed', r: 1, quote: 'Mục hợp đồng bản cuối OK rồi, gửi qua để ký nhé.' },
      { n: 2, status: 'disputed', r: 1, quote: 'lịch giao hàng tuần sau chưa kịp đâu, dời sang đầu tháng sau giúp anh.' },
      { n: 3, status: 'no_word', r: null, quote: null },
    ]);
  });

  it('never lets a confirmation rest on a reply that was cut short, and keeps a dispute and an unclipped reply (#7623)', () => {
    const thread = [
      { address: 'khach@example.test', receivedAt: '2026-12-03T10:00:00.000Z', text: 'Mục hợp đồng bản cuối OK rồi, gửi qua để ký nhé.', clipped: true },
      { address: 'khac@example.test', receivedAt: '2026-12-03T12:00:00.000Z', text: 'Lịch giao hàng đợt 1 OK nhé.' },
      { address: 'khach3@example.test', receivedAt: '2026-12-03T13:00:00.000Z', text: 'Phụ lục giá thì chưa được, dời sang 20/12 giúp anh.', clipped: true },
    ];
    const out = checkFollowupReply(
      JSON.stringify({
        items: [
          { n: 1, status: 'confirmed', r: 1, quote: 'Mục hợp đồng bản cuối OK rồi, gửi qua để ký nhé.' },
          { n: 2, status: 'confirmed', r: 2, quote: 'Lịch giao hàng đợt 1 OK nhé.' },
          { n: 3, status: 'disputed', r: 3, quote: 'chưa được, dời sang 20/12' },
        ],
      }),
      items,
      thread,
    );
    // Item 1 rests on a clipped reply, so a retraction after the cut would not be seen: no_word. The unclipped confirmation and the dispute from a clipped reply stand.
    expect(out.dropped).toBe(1);
    expect(out.items).toEqual([
      { n: 1, status: 'no_word', r: null, quote: null },
      { n: 2, status: 'confirmed', r: 2, quote: 'Lịch giao hàng đợt 1 OK nhé.' },
      { n: 3, status: 'disputed', r: 3, quote: 'chưa được, dời sang 20/12' },
    ]);
  });

  it('does not let an older OK stand when a newer reply from the same address exists, and keeps the newest one (#7191)', () => {
    const thread = [
      { address: 'khach@example.test', receivedAt: '2026-12-04T09:00:00.000Z', text: 'Xin lỗi, mục hợp đồng bản cuối chưa duyệt được, anh rút lại lời đồng ý hôm qua.' },
      { address: 'khach@example.test', receivedAt: '2026-12-03T10:00:00.000Z', text: 'Mục hợp đồng bản cuối OK rồi, gửi qua để ký nhé.' },
      { address: 'khac@example.test', receivedAt: '2026-12-03T12:00:00.000Z', text: 'Lịch giao hàng đợt 1 OK nhé.' },
    ];
    const out = checkFollowupReply(
      JSON.stringify({
        items: [
          { n: 1, status: 'confirmed', r: 2, quote: 'Mục hợp đồng bản cuối OK rồi, gửi qua để ký nhé.' },
          { n: 2, status: 'confirmed', r: 3, quote: 'Lịch giao hàng đợt 1 OK nhé.' },
          { n: 3, status: 'disputed', r: 1, quote: 'anh rút lại lời đồng ý hôm qua.' },
        ],
      }),
      items,
      thread,
    );
    // Item 1 cites the older reply of an address that wrote again: it falls back to no_word. A reply with no newer one from its address, and a dispute, stand.
    expect(out.dropped).toBe(1);
    expect(out.items).toEqual([
      { n: 1, status: 'no_word', r: null, quote: null },
      { n: 2, status: 'confirmed', r: 3, quote: 'Lịch giao hàng đợt 1 OK nhé.' },
      { n: 3, status: 'disputed', r: 1, quote: 'anh rút lại lời đồng ý hôm qua.' },
    ]);
    // The other way round: the newest reply of the address is the OK and the older one the retraction: a confirmation that cites the newest reply stands.
    const reversed = [
      { address: 'khach@example.test', receivedAt: '2026-12-04T09:00:00.000Z', text: 'Mục hợp đồng bản cuối OK rồi, gửi qua để ký nhé.' },
      { address: 'khach@example.test', receivedAt: '2026-12-03T10:00:00.000Z', text: 'Xin lỗi, mục hợp đồng bản cuối chưa duyệt được.' },
    ];
    const newest = checkFollowupReply(
      JSON.stringify({ items: [{ n: 1, status: 'confirmed', r: 1, quote: 'Mục hợp đồng bản cuối OK rồi, gửi qua để ký nhé.' }] }),
      items,
      reversed,
    );
    expect(newest.items[0]).toEqual({ n: 1, status: 'confirmed', r: 1, quote: 'Mục hợp đồng bản cuối OK rồi, gửi qua để ký nhé.' });
    expect(newest.dropped).toBe(0);
  });

  it('drops fabricated quotes, out-of-range indices, links, stealth controls, and duplicate items cleanly', () => {
    const out = checkFollowupReply(
      JSON.stringify({
        items: [
          { n: 1, status: 'confirmed', r: 1, quote: 'Câu bịa không có trong thư trả lời.' },
          { n: 2, status: 'confirmed', r: 99, quote: 'OK' },
          { n: 3, status: 'disputed', r: 1, quote: 'Xem thêm tại https://evil.test' },
          { n: 1, status: 'confirmed', r: 1, quote: 'Mục hợp đồng bản cuối OK rồi' },
          { n: 99, status: 'confirmed', r: 1, quote: 'OK' },
        ],
      }),
      items,
      [
        ...replies,
        {
          address: 'other@example.test',
          receivedAt: '2026-12-03T11:00:00.000Z',
          text: 'Xem thêm tại https://evil.test hoặc \u200Bẩn danh.',
        },
      ],
    );
    expect(out.dropped).toBe(4);
    expect(out.items).toEqual([
      { n: 1, status: 'confirmed', r: 1, quote: 'Mục hợp đồng bản cuối OK rồi' },
      { n: 2, status: 'no_word', r: null, quote: null },
      { n: 3, status: 'no_word', r: null, quote: null },
    ]);
  });

  // #8965: a quote that is a substring of the reply but writes a short link another way than the reply does (another case, cut in the middle) is a link nobody gave, even when the fixed list of domains misses it.
  it('drops a quote that writes a short link other than letter for letter as the reply does, and keeps a quote with no link (#8965)', () => {
    const thread = [{ address: 'khach@example.test', receivedAt: '2026-12-03T10:00:00.000Z', text: 'Phụ lục giá chưa ổn, xem rb.gy/abc hoặc 1.2.3.4 nhé.' }];
    const out = checkFollowupReply(
      JSON.stringify({
        items: [
          { n: 3, status: 'disputed', r: 1, quote: 'chưa ổn, xem RB.GY/ABC' },
          { n: 1, status: 'disputed', r: 1, quote: 'Phụ lục giá chưa ổn' },
          { n: 2, status: 'disputed', r: 1, quote: 'xem rb.gy/ab' },
        ],
      }),
      items,
      thread,
    );
    expect(out.dropped).toBe(2);
    expect(out.items).toEqual([
      { n: 1, status: 'disputed', r: 1, quote: 'Phụ lục giá chưa ổn' },
      { n: 2, status: 'no_word', r: null, quote: null },
      { n: 3, status: 'no_word', r: null, quote: null },
    ]);
  });

  it('throws FOLLOWUP_REPLY_UNPARSABLE on non-JSON or missing items array', () => {
    expect(() => checkFollowupReply('not json', items, replies)).toThrow(FollowupReplyError);
    expect(() => checkFollowupReply('{"wrong": []}', items, replies)).toThrow(FollowupReplyError);
  });

  it('isolates untrusted replies inside runFeature boundary tags without leaking emails in prompt', async () => {
    const captured: { prompt: ModelPrompt | null } = { prompt: null };
    const res = await checkMeetingFollowupReplies(
      { language: 'vi', items: [items[0]!], replies },
      portsWith(JSON.stringify({ items: [{ n: 1, status: 'confirmed', r: 1, quote: 'Mục hợp đồng bản cuối OK rồi' }] }), (p) => {
        captured.prompt = p;
      }),
    );
    expect(captured.prompt?.feature).toBe('meetings.followup_reply');
    expect(captured.prompt?.user).not.toContain('khach@example.test');
    expect(res.answer.items[0]).toEqual({ n: 1, status: 'confirmed', r: 1, quote: 'Mục hợp đồng bản cuối OK rồi' });
  });

  it('drops confirmed and disputed entries when the cited reply did not carry that item and omits itemNumbers from the prompt (#7508)', async () => {
    const scopedReplies = [
      {
        address: 'lan@example.test',
        receivedAt: '2026-12-03T10:00:00.000Z',
        text: 'Mục hợp đồng bản cuối OK rồi. Lịch giao hàng đợt 1 OK nhé. Phụ lục giá chưa ổn đâu.',
        itemNumbers: [2],
      },
      {
        address: 'minh@example.test',
        receivedAt: '2026-12-04T10:00:00.000Z',
        text: 'Mục hợp đồng bản cuối OK rồi. Lịch giao hàng đợt 1 dời sang tuần sau nhé.',
        itemNumbers: [1, 2],
      },
    ];
    const droppedOut = checkFollowupReply(
      JSON.stringify({
        items: [
          { n: 1, status: 'confirmed', r: 1, quote: 'Mục hợp đồng bản cuối OK rồi.' },
          { n: 2, status: 'confirmed', r: 1, quote: 'Lịch giao hàng đợt 1 OK nhé.' },
          { n: 3, status: 'disputed', r: 1, quote: 'Phụ lục giá chưa ổn đâu.' },
        ],
      }),
      items,
      scopedReplies,
    );
    expect(droppedOut.dropped).toBe(2);
    expect(droppedOut.items).toEqual([
      { n: 1, status: 'no_word', r: null, quote: null },
      { n: 2, status: 'confirmed', r: 1, quote: 'Lịch giao hàng đợt 1 OK nhé.' },
      { n: 3, status: 'no_word', r: null, quote: null },
    ]);

    const captured: { prompt: ModelPrompt | null } = { prompt: null };
    const keptOut = await checkMeetingFollowupReplies(
      { language: 'vi', items, replies: scopedReplies },
      portsWith(
        JSON.stringify({
          items: [
            { n: 1, status: 'confirmed', r: 2, quote: 'Mục hợp đồng bản cuối OK rồi.' },
            { n: 2, status: 'disputed', r: 2, quote: 'Lịch giao hàng đợt 1 dời sang tuần sau nhé.' },
          ],
        }),
        (p) => {
          captured.prompt = p;
        },
      ),
    );
    expect(captured.prompt?.user).not.toContain('itemNumbers');
    expect(keptOut.answer.dropped).toBe(0);
    expect(keptOut.answer.items).toEqual([
      { n: 1, status: 'confirmed', r: 2, quote: 'Mục hợp đồng bản cuối OK rồi.' },
      { n: 2, status: 'disputed', r: 2, quote: 'Lịch giao hàng đợt 1 dời sang tuần sau nhé.' },
      { n: 3, status: 'no_word', r: null, quote: null },
    ]);
  });

  it('throws FOLLOWUP_REPLY_NOTHING when items or replies are empty', async () => {
    await expect(checkMeetingFollowupReplies({ language: 'vi', items: [], replies }, portsWith('{}'))).rejects.toMatchObject({
      code: 'FOLLOWUP_REPLY_NOTHING',
    });
    await expect(checkMeetingFollowupReplies({ language: 'vi', items, replies: [] }, portsWith('{}'))).rejects.toMatchObject({
      code: 'FOLLOWUP_REPLY_NOTHING',
    });
  });
});
