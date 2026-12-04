// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Dy's opt-in contact signature extraction orchestration (#6496, Phase 1c of #6362).
import { describe, expect, it } from 'vitest';
import { AiBudgetExhaustedError, InboxReader, type ContactProfileGenerator } from '@ludy/agent';
import type { ContactProfileExtractAuditInput, ContactProfileExtractSourceOutput } from '@ludy/kernel-contract';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { contactProfileExtractAi, extractContactProfileWithDy } from '../src/contact-profile-ai.ts';

const PARTY_ID = '00000000-0000-4000-8000-000000000011';
const MSG_ID = '00000000-0000-4000-8000-000000000022';
const CONV_ID = '00000000-0000-4000-8000-000000000033';

function cleanSource(overrides: Partial<ContactProfileExtractSourceOutput> = {}): ContactProfileExtractSourceOutput {
  return {
    aiStopped: false,
    aiBudgetSpent: false,
    wordsAllowed: true,
    currentParty: {
      id: PARTY_ID,
      kind: 'person',
      name: 'Nguyễn Văn An',
      address: null,
      email: 'an@hoamai.test',
      phone: null,
      taxCode: null,
      jobTitle: null,
      website: null,
      version: 2,
    },
    missing: {
      phone: true,
      jobTitle: true,
      website: true,
      companyName: true,
    },
    verifiedDomains: ['hoamai.test'],
    messages: [
      {
        id: MSG_ID,
        conversationId: CONV_ID,
        body: 'Trân trọng,\nNguyễn Văn An\nTrưởng phòng Kinh doanh\nCông ty TNHH Hoa Mai\nSĐT: 0912345678\nhttps://hoamai.test',
      },
    ],
    ...overrides,
  };
}

function makeReader(contactProfile: ContactProfileGenerator) {
  return new InboxReader({ baseURL: 'http://127.0.0.1:0/v1', apiKey: 'test', model: 'test-model' }, { contactProfile });
}

describe('extractContactProfileWithDy (#6496)', () => {
  it('returns verified dy_signature fields + companyHint and audits IDs and counts only', async () => {
    const audits: ContactProfileExtractAuditInput[] = [];
    const reader = makeReader(async () => ({
      output: {
        jobTitle: 'Trưởng phòng Kinh doanh',
        companyName: 'Công ty TNHH Hoa Mai',
        phone: '0912345678',
        website: 'https://hoamai.test',
      },
      usage: { inputTokens: 60, outputTokens: 20 },
    }));

    const out = await extractContactProfileWithDy(
      contactProfileExtractAi(reader, new DraftBudget()),
      'org-1',
      'user-1',
      { partyId: PARTY_ID, conversationId: CONV_ID },
      {
        readSource: async () => cleanSource(),
        recordAudit: async (entry) => void audits.push(entry),
      },
    );

    expect(out.ai).toBe('ok');
    expect(out.tainted).toBe(true);
    expect(out.companyHint).toBe('Công ty TNHH Hoa Mai');
    expect(out.fields).toEqual([
      expect.objectContaining({ field: 'jobTitle', value: 'Trưởng phòng Kinh doanh', sourceKind: 'dy_signature', sourceId: MSG_ID, tainted: true }),
      expect.objectContaining({ field: 'website', value: 'https://hoamai.test', sourceKind: 'dy_signature', sourceId: MSG_ID, tainted: true }),
      expect.objectContaining({ field: 'phone', value: '0912345678', sourceKind: 'dy_signature', sourceId: MSG_ID, tainted: true }),
    ]);
    expect(audits).toEqual([
      {
        targetPartyId: PARTY_ID,
        aiState: 'ok',
        messagesCount: 1,
        sourceChars: expect.any(Number),
        fieldsCount: 3,
        refusedCode: null,
      },
    ]);
  });

  it('handles off, wordsAllowed=false, paused, budget, busy, refused, and failed without throwing', async () => {
    const runWith = async (
      ai: ReturnType<typeof contactProfileExtractAi>,
      sourceOverrides: Partial<ContactProfileExtractSourceOutput> = {},
    ) => {
      const audits: ContactProfileExtractAuditInput[] = [];
      const out = await extractContactProfileWithDy(
        ai,
        'org-1',
        'user-1',
        { partyId: PARTY_ID },
        {
          readSource: async () => cleanSource(sourceOverrides),
          recordAudit: async (entry) => void audits.push(entry),
        },
      );
      return { out, audit: audits[0]! };
    };

    let readerCalled = false;
    const trackingReader = makeReader(async () => {
      readerCalled = true;
      return { output: null, usage: { inputTokens: 0, outputTokens: 0 } };
    });

    const off = await runWith(contactProfileExtractAi(null, new DraftBudget()));
    expect(off.out.ai).toBe('off');
    expect(off.out.fields).toEqual([]);

    const wordsOff = await runWith(contactProfileExtractAi(trackingReader, new DraftBudget()), { wordsAllowed: false });
    expect(wordsOff.out.ai).toBe('off');
    expect(readerCalled).toBe(false);

    const paused = await runWith(contactProfileExtractAi(trackingReader, new DraftBudget()), { aiStopped: true });
    expect(paused.out.ai).toBe('paused');
    expect(readerCalled).toBe(false);

    const budgetDb = await runWith(contactProfileExtractAi(trackingReader, new DraftBudget()), { aiBudgetSpent: true });
    expect(budgetDb.out.ai).toBe('budget');
    expect(readerCalled).toBe(false);

    const busyBudget = new DraftBudget();
    const held = busyBudget.take('org-1', 'user-1');
    expect(held.allowed).toBe(true);
    const busy = await runWith(contactProfileExtractAi(trackingReader, busyBudget));
    expect(busy.out.ai).toBe('busy');
    if (held.allowed) held.release();

    const refusedReader = makeReader(async () => ({
      output: { jobTitle: 'Chức danh bịa đặt', companyName: null, phone: null, website: null },
      usage: { inputTokens: 30, outputTokens: 10 },
    }));
    const refused = await runWith(contactProfileExtractAi(refusedReader, new DraftBudget()));
    expect(refused.out.ai).toBe('refused');
    expect(refused.out.fields).toEqual([]);
    expect(refused.audit.refusedCode).toBe('NOT_VERBATIM');

    const exhaustedReader = makeReader(async () => {
      throw new AiBudgetExhaustedError('org', null);
    });
    const budgetMeter = await runWith(contactProfileExtractAi(exhaustedReader, new DraftBudget()));
    expect(budgetMeter.out.ai).toBe('budget');

    const failedReader = makeReader(async () => {
      throw new Error('upstream_timeout');
    });
    const failed = await runWith(contactProfileExtractAi(failedReader, new DraftBudget()));
    expect(failed.out.ai).toBe('failed');

    // Empty-after-HTML-strip messages skip model call and refund DraftBudget ticket.
    const refundBudget = new DraftBudget({ perUserPerMinute: 1, perOrgPerMinute: 1 });
    let calledOnEmpty = false;
    const emptyReader = makeReader(async () => {
      calledOnEmpty = true;
      return { output: null, usage: { inputTokens: 0, outputTokens: 0 } };
    });
    const htmlOnly = await runWith(contactProfileExtractAi(emptyReader, refundBudget), {
      messages: [{ id: MSG_ID, conversationId: CONV_ID, body: '<!-- hidden --><script>alert(1)</script>' }],
    });
    expect(htmlOnly.out.ai).toBe('ok');
    expect(calledOnEmpty).toBe(false);
    // Refunded ticket allows immediate next take without hitting perUserPerMinute=1 limit.
    const nextTicket = refundBudget.take('org-1', 'user-1');
    expect(nextTicket.allowed).toBe(true);
    if (nextTicket.allowed) nextTicket.release();
  });
});
