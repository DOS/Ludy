// SPDX-License-Identifier: AGPL-3.0-only
// The hook of the opt-out by reply in the inbound mail worker (#12178): after the Inbox has a customer's reply, `applyFollowupStop` asks the kernel to put the sender on the suppression list ONLY when the first line of the reply is a stop
// word and the reply names its direct parent (In-Reply-To) from a valid sender; the kernel command decides the rest (see followup-optout.db.test.ts). No other reply costs a command, and a failing command never loses the reply.
import { describe, expect, it } from 'vitest';
import type { ConversationEvent } from '@ludy/kernel-contract';
import { applyFollowupStop, type InboundProcessDeps } from '../src/inbound.ts';

const PARENT = '<followup-1@ludy.test>';
const event = (over: Record<string, unknown> = {}): ConversationEvent =>
  ({
    kind: 'email',
    threadId: '<reply-1@client.test>',
    messageId: '<reply-1@client.test>',
    direction: 'in',
    contact: { id: 'khach@client.test', name: 'Khách' },
    text: 'STOP',
    at: '2026-12-23T10:00:00.000Z',
    verified: true,
    ...over,
  }) as unknown as ConversationEvent;

function harness(behaviour: 'ok' | 'throw' = 'ok') {
  const calls: Array<{ name: string; input: Record<string, unknown>; options: Record<string, unknown> }> = [];
  const deps = {
    runtime: {
      execute: async (name: string, input: Record<string, unknown>, options: Record<string, unknown>) => {
        calls.push({ name, input, options });
        if (behaviour === 'throw') throw new Error('boom');
        return { outcome: 'applied' };
      },
    },
  } as unknown as InboundProcessDeps;
  return { deps, calls };
}

const ORG = '00000000-0000-4000-8000-0000000000aa';

describe('applyFollowupStop', () => {
  it('asks the kernel to stop the sender for a reply whose first line is a stop word, as the system, with what the Inbox read', async () => {
    const h = harness();
    expect(await applyFollowupStop(h.deps, ORG, event(), PARENT)).toBe('applied');
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]?.name).toBe('kernel.mail.reply_stop');
    expect(h.calls[0]?.input).toEqual({ sender: 'khach@client.test', inReplyTo: PARENT, replyMessageId: '<reply-1@client.test>', text: 'STOP', verified: true, autoReply: false });
    expect(h.calls[0]?.options).toEqual({ actor: { type: 'system', component: 'inbound.followup_stop' }, orgId: ORG });
  });

  it('passes what the Inbox knew of the reply: unverified and auto-reply stay unverified and auto-reply (the command refuses them)', async () => {
    const h = harness();
    await applyFollowupStop(h.deps, ORG, event({ verified: false, isAutoReply: true }), PARENT);
    expect(h.calls[0]?.input).toMatchObject({ verified: false, autoReply: true });
  });

  it('reads what the customer wrote, not the Inbox text with the note about a file it did not keep (#12239)', async () => {
    const NOTE = 'Tệp đính kèm (chỉ hiện tên, không lưu nội dung):\n- the-card.vcf (VCF, 1 KB)';
    const withNote = event({ text: `STOP\n\n${NOTE}` });
    // Read as the Inbox shows it, the note is more content after the stop word: no stop (the way it was read before).
    const alone = harness();
    expect(await applyFollowupStop(alone.deps, ORG, withNote, PARENT)).toBeNull();
    expect(alone.calls).toHaveLength(0);
    // Read as the customer wrote it, it is a stop, and the command gets the customer's words only.
    const h = harness();
    expect(await applyFollowupStop(h.deps, ORG, withNote, PARENT, 'STOP')).toBe('applied');
    expect(h.calls[0]?.input).toMatchObject({ text: 'STOP' });
    // The customer's own extra sentence still makes it no stop, with or without a note.
    const more = harness();
    expect(await applyFollowupStop(more.deps, ORG, event({ text: `STOP, gửi hóa đơn cho tôi\n\n${NOTE}` }), PARENT, 'STOP, gửi hóa đơn cho tôi')).toBeNull();
    // A mail with no words (only a file) is no stop: its words are empty, whatever the Inbox text says.
    const empty = harness();
    expect(await applyFollowupStop(empty.deps, ORG, event({ text: NOTE }), PARENT, '')).toBeNull();
    expect(more.calls.length + empty.calls.length).toBe(0);
  });

  it('costs no command for a reply that is no stop, however it mentions stopping', async () => {
    for (const text of ['Cảm ơn bạn', 'không dừng được', 'đừng dừng lại', "please don't stop", 'Chào bạn,\nSTOP', 'OK\n> STOP', 'stop by tomorrow', '', 'Dừng lại', 'Dừng?', 'Stop?', 'Dừng\nlại dự án nhé', 'Stop\nthe project now', 'Hủy đăng ký', 'Remove me']) {
      const h = harness();
      expect(await applyFollowupStop(h.deps, ORG, event({ text }), PARENT), JSON.stringify(text)).toBeNull();
      expect(h.calls, JSON.stringify(text)).toHaveLength(0);
    }
  });

  it('costs no command for a stop that names no parent, from no valid sender, or that is not an inbound email', async () => {
    for (const [over, parent] of [[{}, undefined], [{}, null], [{}, ''], [{}, '   '], [{}, `<${'x'.repeat(999)}>`], [{ contact: { id: 'không phải thư', name: 'x' } }, PARENT], [{ contact: { id: '', name: 'x' } }, PARENT], [{ direction: 'out' }, PARENT], [{ kind: 'zalo' }, PARENT]] as const) {
      const h = harness();
      expect(await applyFollowupStop(h.deps, ORG, event(over), parent), JSON.stringify([over, parent])).toBeNull();
      expect(h.calls, JSON.stringify([over, parent])).toHaveLength(0);
    }
  });

  it('passes only the In-Reply-To as the parent, trimmed, whatever else the event says it references', async () => {
    const h = harness();
    await applyFollowupStop(h.deps, ORG, event({ refs: ['<older@ludy.test>', PARENT] }), `  ${PARENT}  `);
    expect(h.calls[0]?.input).toMatchObject({ inReplyTo: PARENT });
    expect(JSON.stringify(h.calls[0]?.input)).not.toContain('older@ludy.test');
  });

  it('reports a failing command as failed and throws nothing, so the reply stays in the Inbox', async () => {
    const h = harness('throw');
    expect(await applyFollowupStop(h.deps, ORG, event(), PARENT)).toBe('failed');
    expect(h.calls).toHaveLength(1);
  });
});
