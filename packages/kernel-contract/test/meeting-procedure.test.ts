// SPDX-License-Identifier: AGPL-3.0-only
// The shapes and the rules of "Viết thành quy trình" that the module's save command applies (#5888): what a title and a step may hold against the transcript lines, and the note body made by code.
import { describe, expect, it } from 'vitest';
import {
  PROCEDURE_STEPS_MAX,
  procedureBody,
  procedureClean,
  procedureClock,
  procedureProblem,
  zProcedureAnswer,
  zProcedureProposal,
  zProcedureResult,
  zProcedureSave,
  type ProcedureLine,
  type ProcedureStep,
} from '../src/index.ts';

const LINES: ProcedureLine[] = [
  { second: 0, speaker: 'Lan', text: 'Chào mọi người, hôm nay hướng dẫn khóa sổ.' },
  { second: 20, speaker: 'Nam', text: 'Bước một là đối chiếu sổ phụ.' },
  { second: 65, speaker: 'Lan', text: 'Duyệt trước 5 giờ chiều.' },
];
const step = (text: string, cites: number[] = [20], who: string | null = null): ProcedureStep => ({ text, who, cites });

describe('the label of a speaker and the length of a text', () => {
  it('refuses a who that is a label the transcript has but is not plain text, since it lands verbatim in the note', () => {
    const lines: ProcedureLine[] = [{ second: 0, speaker: '[Lan](https://x.example)', text: 'Chào mọi người.' }];
    expect(procedureProblem('Quy trình', [step('Khóa sổ.', [0], '[Lan](https://x.example)')], lines)).toEqual({ problem: 'WHO', step: 1 });
    const links: ProcedureLine[] = [{ second: 0, speaker: 'http://x.example', text: 'Chào mọi người.' }];
    expect(procedureProblem('Quy trình', [step('Khóa sổ.', [0], 'http://x.example')], links)).toEqual({ problem: 'WHO', step: 1 });
  });

  it('counts the limits in code points but lets the schema hold the UTF-16 length of a kept text: 250 astral characters pass the shape', () => {
    const text = '\u{1F600}'.repeat(250);
    expect(zProcedureProposal.safeParse({ title: 'Quy trình', steps: [{ text, who: null, cites: [0] }] }).success).toBe(true);
    expect(procedureProblem('Quy trình', [step(text, [0])], LINES)).toBeNull();
  });
});

describe('the length of a title is counted in characters everywhere (#7512)', () => {
  it('takes 120 astral characters in the proposal and the stored result alike, and refuses 121 in both', () => {
    const steps = [{ text: 'Khóa sổ.', who: null, cites: [0] }];
    const hash = 'a'.repeat(32);
    const accept = (title: string) => [zProcedureProposal.safeParse({ title, steps }).success, zProcedureResult.safeParse({ v: 1, title, steps, dropped: 0, transcriptHash: hash }).success];
    // A title of 120 characters that are two UTF-16 units each is 240 units: the proposal took it and the result did not, before.
    expect(accept('😀'.repeat(120))).toEqual([true, true]);
    expect(accept('😀'.repeat(121))).toEqual([false, false]);
    expect(accept('a'.repeat(120))).toEqual([true, true]);
    expect(accept('a'.repeat(121))).toEqual([false, false]);
    expect(accept('ab')).toEqual([false, false]);
    expect(accept('abc')).toEqual([true, true]);
  });
});

describe('procedureProblem', () => {
  it('accepts steps that cite real lines, say only figures those lines say and name a speaker the transcript has', () => {
    expect(procedureProblem('Quy trình khóa sổ', [step('Đối chiếu sổ phụ.', [20], 'Nam'), step('Duyệt trước 5 giờ chiều.', [65, 0], 'Lan'), step('Khóa sổ.', [0])], LINES)).toBeNull();
    // A figure in the title only has to be said somewhere in the transcript.
    expect(procedureProblem('Duyệt trước 5 giờ', [step('Khóa sổ.', [0])], LINES)).toBeNull();
  });

  it('names the first rule a step breaks and which step it is', () => {
    const title = 'Quy trình khóa sổ';
    expect(procedureProblem(title, [step('Khóa sổ.', [33])], LINES)).toEqual({ problem: 'CITE', step: 1 });
    expect(procedureProblem(title, [step('Khóa sổ.', [20, 20])], LINES)).toEqual({ problem: 'CITE', step: 1 });
    expect(procedureProblem(title, [step('Khóa sổ.', [0, 20, 65, 20])], LINES)).toEqual({ problem: 'CITE', step: 1 });
    expect(procedureProblem(title, [step('Khóa sổ.', [])], LINES)).toEqual({ problem: 'CITE', step: 1 });
    expect(procedureProblem(title, [step('Khóa sổ.', [0], 'Giám đốc Trần')], LINES)).toEqual({ problem: 'WHO', step: 1 });
    expect(procedureProblem(title, [step('Khóa sổ.', [0], 'lan')], LINES)).toEqual({ problem: 'WHO', step: 1 });
    expect(procedureProblem(title, [step('Duyệt trước 6 giờ chiều.', [65])], LINES)).toEqual({ problem: 'FIGURE', step: 1 });
    expect(procedureProblem(title, [step('Duyệt trước 5 giờ chiều.', [20])], LINES)).toEqual({ problem: 'FIGURE', step: 1 });
    expect(procedureProblem(title, [step('Khóa sổ.', [0]), step('ab', [0])], LINES)).toEqual({ problem: 'TEXT', step: 2 });
    expect(procedureProblem(title, [], LINES)).toEqual({ problem: 'TEXT', step: null });
  });

  it('holds every text to plain text: no tag, code span, markdown link, address, email or run of 8 digits', () => {
    for (const bad of ['<b>Khóa sổ</b>', 'Chạy `khóa sổ`', 'Xem [tài liệu](x)', 'Gửi an@x.example', 'Xem https://evil.example', 'Xem ftp://evil.example', 'Xem www.evil.example', 'Mã 12345678']) {
      expect(procedureProblem('Quy trình khóa sổ', [step(bad, [0])], LINES), bad).toMatchObject({ problem: 'TEXT' });
      expect(procedureProblem(bad, [step('Khóa sổ.', [0])], LINES), bad).toEqual({ problem: 'TITLE', step: null });
    }
    expect(procedureProblem('Quy trình', [step('x'.repeat(301), [0])], LINES)).toEqual({ problem: 'TEXT', step: 1 });
    expect(procedureProblem('Quy trình 999', [step('Khóa sổ.', [0])], LINES)).toEqual({ problem: 'TITLE', step: null });
    expect(procedureProblem('Quy trình', Array.from({ length: PROCEDURE_STEPS_MAX + 1 }, (_, i) => step(`Bước ${i}`, [0])), LINES)).toEqual({ problem: 'TEXT', step: null });
  });
});

describe('procedureClean and procedureBody', () => {
  it('cleans a text to one line without invisible or control characters, and renders the body by code, one numbered line a step', () => {
    expect(procedureClean('  Khóa​ sổ‮  \n cuối tháng\u0007 ')).toBe('Khóa sổ cuối tháng');
    expect(procedureClock(65)).toBe('01:05');
    expect(procedureClock(3725)).toBe('1:02:05');
    expect(procedureBody([step('Đối chiếu sổ phụ.', [20], 'Nam'), step('Duyệt trước 5 giờ chiều.', [65, 0], null)])).toBe('1. Đối chiếu sổ phụ. (Nam, 00:20)\n2. Duyệt trước 5 giờ chiều. (01:05, 00:00)');
  });
});

describe('the shapes', () => {
  it('refuses a proposal with no step, too many, a step with no citation or more than three, and any extra field', () => {
    const ok = { title: 'Quy trình', steps: [step('Khóa sổ.')] };
    expect(zProcedureProposal.safeParse(ok).success).toBe(true);
    expect(zProcedureProposal.safeParse({ ...ok, steps: [] }).success).toBe(false);
    expect(zProcedureProposal.safeParse({ ...ok, steps: Array.from({ length: PROCEDURE_STEPS_MAX + 1 }, () => step('Khóa sổ.')) }).success).toBe(false);
    expect(zProcedureProposal.safeParse({ ...ok, steps: [step('Khóa sổ.', [])] }).success).toBe(false);
    expect(zProcedureProposal.safeParse({ ...ok, steps: [step('Khóa sổ.', [0, 1, 2, 3])] }).success).toBe(false);
    expect(zProcedureProposal.safeParse({ ...ok, tone: 'angry' }).success).toBe(false);
    expect(zProcedureProposal.safeParse({ ...ok, steps: [{ ...step('Khóa sổ.'), mood: 'x' }] }).success).toBe(false);
  });

  it('answers with a proposal and the run it was stored under, or with a reason and no run, and a save carries the meeting and the run only', () => {
    const id = '11111111-1111-4111-8111-111111111111';
    expect(zProcedureAnswer.safeParse({ runId: id, proposal: { title: 'Quy trình', steps: [step('Khóa sổ.')] }, reason: null, errorCode: null, dropped: 0 }).success).toBe(true);
    expect(zProcedureAnswer.safeParse({ runId: null, proposal: null, reason: 'empty', errorCode: null, dropped: 0 }).success).toBe(true);
    expect(zProcedureAnswer.safeParse({ runId: null, proposal: null, reason: 'failed', errorCode: 'PROCEDURE_TIMEOUT', dropped: 0 }).success).toBe(true);
    expect(zProcedureAnswer.safeParse({ proposal: null, reason: 'empty', errorCode: null, dropped: 0 }).success).toBe(false);
    expect(zProcedureAnswer.safeParse({ runId: null, proposal: null, reason: 'nobody', errorCode: null, dropped: 0 }).success).toBe(false);
    expect(zProcedureSave.safeParse({ meetingId: id, runId: id }).success).toBe(true);
    // Nothing of the proposal travels with the save: no title, no steps, no note id.
    expect(zProcedureSave.safeParse({ meetingId: id, runId: id, title: 'Quy trình' }).success).toBe(false);
    expect(zProcedureSave.safeParse({ meetingId: id, runId: id, steps: [step('Khóa sổ.')] }).success).toBe(false);
    expect(zProcedureSave.safeParse({ meetingId: id }).success).toBe(false);
    expect(zProcedureSave.safeParse({ meetingId: 'x', runId: id }).success).toBe(false);
  });

  it('keeps in the run\'s private result the proposal and the fingerprint of the lines, strictly', () => {
    const ok = { v: 1, title: 'Quy trình', steps: [step('Khóa sổ.')], dropped: 0, transcriptHash: 'a'.repeat(32) };
    expect(zProcedureResult.safeParse(ok).success).toBe(true);
    expect(zProcedureResult.safeParse({ ...ok, transcriptHash: 'a'.repeat(31) }).success).toBe(false);
    expect(zProcedureResult.safeParse({ ...ok, transcriptHash: 'A'.repeat(32) }).success).toBe(false);
    expect(zProcedureResult.safeParse({ ...ok, v: 2 }).success).toBe(false);
    expect(zProcedureResult.safeParse({ ...ok, steps: [] }).success).toBe(false);
    expect(zProcedureResult.safeParse({ ...ok, extra: 1 }).success).toBe(false);
    // A run that stored nothing (a count of what was dropped) is not a proposal.
    expect(zProcedureResult.safeParse({ v: 1, steps: 0, dropped: 2 }).success).toBe(false);
  });
});
