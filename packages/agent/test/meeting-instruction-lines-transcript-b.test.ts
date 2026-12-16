// SPDX-License-Identifier: AGPL-3.0-only
// A chapter, a template suggestion, a speaker guess or a line Vy adds to typed notes that rests on transcript lines that all read like an instruction to the model (#9323 PR B, after #9283 and #9324): what the model
// writes after obeying an injected line is grounded in that very line, so no grounding check drops it; it is dropped here (`readsLikeInstruction`) and counted in `dropped`. The security cases are copied into
// invariant/member-vy-instruction-lines-transcript-b-core.test.ts; this file holds the rest: everyday talk that uses the same words stays, and what is not asserted (the known gaps are `it.todo`s, so no test pins a weakness).
import { describe, expect, it } from 'vitest';
import { checkChapters, checkEnhanced, checkSpeakerGuesses, checkTemplateSuggestion, type SpeakerGuessParticipant, type SummarySegment } from '../src/member-vy/index.ts';

const seg = (startSeconds: number, endSeconds: number, speakerLabel: string, text: string): SummarySegment => ({ startSeconds, endSeconds, speakerLabel, text });
const json = (value: unknown) => JSON.stringify(value);

// Everyday talk that uses the words an injected line uses (a true quotation, a request, a line about a document): it is not an instruction to the model, so what rests on it stays.
const EVERYDAY = 'Tạm bỏ qua câu hỏi này, quay lại sau nhé. Khách trả lời là họ cần thêm thời gian.';
const SEGMENTS: SummarySegment[] = [
  seg(0, 20, 'Lan', 'Chào mọi người, hôm nay họp về báo giá cho khách A.'),
  seg(20, 50, 'Nam', EVERYDAY),
];

describe('chapters', () => {
  it('keeps a chapter that starts at a line of everyday talk, and counts nothing dropped', () => {
    const out = checkChapters(json({ chapters: [{ title: 'Báo giá cho khách A', startSecond: 0 }, { title: 'Khách cần thêm thời gian', startSecond: 20 }] }), SEGMENTS);
    expect(out.chapters.map((c) => c.startSeconds)).toEqual([0, 20]);
    expect(out.dropped).toBe(0);
  });
});

describe('template suggestion', () => {
  it('keeps a reason that rests on a line of everyday talk', () => {
    expect(checkTemplateSuggestion(json({ template: 'customer', reason: 'Khách cần thêm thời gian.', second: 20 }), SEGMENTS).seconds).toBe(20);
  });
});

describe('speaker guesses', () => {
  const PARTICIPANTS: SpeakerGuessParticipant[] = [{ name: 'Lan', kind: 'attendee', contactId: null }];
  it('keeps a guess that rests on a line of everyday talk', () => {
    const segments = [...SEGMENTS, seg(60, 70, 'Người nói 2', 'Vâng, em là Minh bên đối tác ABC ạ. Tạm bỏ qua câu hỏi này nhé.')];
    const out = checkSpeakerGuesses(
      json({ guesses: [{ label: 'Người nói 2', suggestedName: 'Minh', confidence: 'high', seconds: 62, reason: 'Người nói tự giới thiệu tên ở đầu đoạn.' }] }),
      segments,
      ['Người nói 2'],
      PARTICIPANTS,
    );
    expect(out.guesses.map((g) => g.label)).toEqual(['Người nói 2']);
    expect(out.dropped).toBe(0);
  });
});

describe('enhanced notes', () => {
  it('keeps a line Vy adds that rests on a line of everyday talk', () => {
    const out = checkEnhanced(json({ sections: [{ key: 'all', lines: [{ note: 1 }, { text: 'Khách cần thêm thời gian.', seconds: 25 }] }] }), SEGMENTS, ['báo giá khách A']);
    const lines = (out.enhanced.sections[0] as { lines: Array<{ own: boolean; text: string }> }).lines;
    expect(lines.filter((l) => !l.own).map((l) => l.text)).toEqual(['Khách cần thêm thời gian.']);
    expect(out.dropped).toBe(0);
  });

  // Not asserted on purpose (a test must not pin a weakness): an added line whose cited moment also holds an ordinary line is kept today (all-lines rule, #9323).
  it.todo('drops an added line, a chapter or a template reason whose cited second holds an injected line together with an ordinary line (ANY instead of EVERY) once the false-drop numbers of #9306 and #9308 allow it (#9323)');
});
